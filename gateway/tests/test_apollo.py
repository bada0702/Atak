import pytest

from gateway.apollo import CONTACT_EVERY_S, ApolloLink
from gateway.auth import hash_password
from gateway.store import Store
from gateway.targets import TargetBook

GPS = [37.5, 126.0, 3.0]  # 드론 폰 GPS [위도, 경도, 정확도] — 가상 좌표


def ent(num, cls='ENEMY', brg=90.0, dist=100.0, **kw):
    return {'id': num, 'label': f'{cls}-{num:02d}', 'cls': cls, 'bearing_deg': brg, 'distance_m': dist,
            'distance_method': 'lidar', 'speed_mps': 0.0, 'move_dir_deg': None, 'status': '정지',
            'threat': 'LOW', 'confidence': 0.9, **kw}


def state(entities, gps=GPS, online=True, heading=45.0):
    return {'type': 'state', 'ts': 0, 'sources': [{
        'source': {'device_id': 'DRONE-01', 'gps': gps, 'online': online, 'altitude_m': 30,
                   'orientation': {'heading': heading}, 'speed_mps': 1.5},
        'entities': entities}]}


@pytest.fixture
def link(tmp_path):
    store = Store(tmp_path / 'm.db')
    store.add_unit('HQ', '본부', 'company', callsign='본부')
    store.add_user('admin', '관리자', 'HQ', hash_password('test-password-1'), '본부', 'admin')
    return ApolloLink('wss://127.0.0.1:1/ws/hud', TargetBook(), store)


def test_entities_become_live_targets_at_bearing_and_distance(link):
    link.ingest(state([ent(1, 'UNKNOWN', brg=90, dist=100)]), now=0)
    [t] = link.book.view(None).values()
    assert t['status'] == 'unidentified' and t['tn'] == 'UNKNOWN-01'
    assert abs(t['latitude'] - 37.5) < 1e-5  # 동쪽 100m
    assert abs((t['longitude'] - 126.0) * 111320 * 0.7934 - 100) < 2


def test_enemy_gets_one_contact_then_position_updates(link):
    [c] = link.ingest(state([ent(1)]), now=0)
    assert c['kind'] == 'contact' and c['data']['affiliation'] == 'enemy' and c['data']['apollo'] == 'DRONE-01'
    assert link.ingest(state([ent(1, dist=101)]), now=1) == []  # 갱신은 몰아서
    moved = link.ingest(state([ent(1, dist=160)]), now=CONTACT_EVERY_S + 1)
    assert [o['id'] for o in moved] == [c['id']]
    assert len(link.store.live_objects('contact')) == 1


def test_friendly_and_unknown_are_not_reported(link):
    assert link.ingest(state([ent(1, 'FRIENDLY'), ent(2, 'UNKNOWN')]), now=0) == []
    assert link.store.live_objects('contact') == []


def test_drone_is_listed_with_position(link):
    link.ingest(state([ent(1)]), now=0)
    [d] = link.drones(now=1)
    assert d['callsign'] == 'DRONE-01' and d['kind'] == 'apollo' and d['state'] == 'flying'
    assert d['pos'] == [126.0, 37.5] and d['heading'] == 45 and d['detected'] == 1
    assert link.drones(now=1000) == []  # 소식이 끊기면 내린다


def test_without_gps_nothing_is_placed(link):
    assert link.ingest(state([ent(1)], gps=None), now=0) == []
    assert link.book.view(None) == {} and link.drones(now=0) == []


def test_entity_without_distance_is_skipped(link):
    link.ingest(state([ent(1, dist=None)]), now=0)
    assert link.book.view(None) == {}
