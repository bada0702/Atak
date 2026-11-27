import xml.etree.ElementTree as ET
from datetime import datetime

from gateway.cot import delete_event, object_event, position_event

NOW = 1_800_000_000.0


def _ts(s: str) -> float:
    return datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()


def _pos(**kw):
    return {'user_id': 'u1', 'callsign': '알파1', 'display_name': '홍길동', 'lat': 37.5, 'lon': 127.0,
            'accuracy': 8, 'heading': 90, 'speed': 2.0, 'symbol': None, 't': int(NOW * 1000), **kw}


def _obj(kind='contact', **data):
    geom = data.pop('geom', {'type': 'Point', 'coordinates': [127.1, 37.6]})
    return {'id': 'c1', 'kind': kind, 'scope': 'all', 'updated_at': '2026-11-28T00:00:00+00:00', 'data': {'geom': geom, **data}}


def test_position_event():
    ev = ET.fromstring(position_event(_pos(), 'n1', NOW))
    assert ev.get('type') == 'a-f-G-U-C' and ev.get('uid') == 'athena-n1-pos-u1' and ev.get('how') == 'm-g'
    pt = ev.find('point')
    assert pt.get('lat') == '37.5' and pt.get('lon') == '127.0' and pt.get('ce') == '8' and pt.get('hae') == '9999999'
    d = ev.find('detail')
    assert d.find('contact').get('callsign') == '알파1'
    assert d.find('__group').get('role') == 'Team Member'
    assert d.find('track').get('speed') == '2.0' and d.find('track').get('course') == '90'
    assert round(_ts(ev.get('stale')) - _ts(ev.get('time'))) == 120


def test_object_event_contact_and_marker():
    ev = ET.fromstring(object_event(_obj(affiliation='enemy', symbol='ship', label='적 고속정'), 'n1', NOW))
    assert ev.get('type') == 'a-h-S' and ev.get('how') == 'h-g-i-g-o' and ev.get('uid') == 'athena-n1-c1'
    assert ev.find('detail/contact').get('callsign') == '적 고속정'
    assert round(_ts(ev.get('stale')) - _ts(ev.get('time'))) == 600
    mk = ET.fromstring(object_event(_obj('marker', icon='op'), 'n1', NOW))
    assert mk.get('type') == 'a-u-G' and mk.find('detail/contact').get('callsign') == '관측소'
    line = _obj('marker', geom={'type': 'LineString', 'coordinates': [[127, 37], [127.1, 37.1]]})
    assert object_event(line, 'n1', NOW) is None


def test_affiliation_and_dimension_map():
    def t(**data):
        return ET.fromstring(object_event(_obj(**data), 'n1', NOW)).get('type')
    assert t(affiliation='friendly').startswith('a-f-')
    assert t(affiliation='neutral').startswith('a-n-')
    assert t(affiliation='unidentified').startswith('a-u-') and t().startswith('a-u-')
    assert t(affiliation='danger').startswith('a-h-')
    assert t(affiliation='enemy', symbol='aircraft') == 'a-h-A'
    assert t(affiliation='enemy', symbol='submarine') == 'a-h-U'
    assert t(affiliation='enemy', symbol='space') == 'a-h-P'
    assert t(affiliation='enemy', symbol='inf') == 'a-h-G-U-C'
    assert t(affiliation='enemy') == 'a-h-G'


def test_delete_event():
    ev = ET.fromstring(delete_event('athena-n1-c1', NOW))
    assert ev.get('type') == 't-x-d-d'
    link = ev.find('detail/link')
    assert link.get('uid') == 'athena-n1-c1' and link.get('relation') == 'none'


def test_text_is_escaped():
    ev = ET.fromstring(object_event(_obj(label='<b>&"'), 'n1', NOW))
    assert ev.find('detail/contact').get('callsign') == '<b>&"'


def test_target_event():
    from gateway.cot import target_event
    ev = ET.fromstring(target_event({'id': 't1', 'name': '적 함정', 'type': 'ship', 'status': 'enemy',
                                     'latitude': 37.0, 'longitude': 125.0, 'speed': 19.4384, 'heading': 270}, 'n1', NOW))
    assert ev.get('uid') == 'athena-n1-t-t1' and ev.get('type') == 'a-h-S'
    assert ev.find('detail/track').get('speed') == '10.0' and ev.find('detail/track').get('course') == '270'
    assert target_event({'id': 'x'}, 'n1', NOW) is None


# ── 받기 (ATAK → 아테나) ──
def _xml(cot_type='a-f-G-U-C', uid='ANDROID-abc', lat=37.5, lon=127.0, stale=90, detail='', iso=None):
    from gateway.cot import _iso
    st = iso if iso is not None else _iso(NOW + stale)
    return (f'<?xml version="1.0" encoding="UTF-8"?><event version="2.0" uid="{uid}" type="{cot_type}" how="m-g" '
            f'time="{_iso(NOW)}" start="{_iso(NOW)}" stale="{st}"><point lat="{lat}" lon="{lon}" hae="10" ce="5" le="9999999"/>'
            f'<detail>{detail}</detail></event>').encode()


def test_parse_atak_sa():
    from gateway.cot import parse_event
    r = parse_event(_xml(detail='<contact callsign="BRAVO"/><track course="45" speed="5"/><takv platform="ATAK-CIV"/>'), NOW)
    t = r['target']
    assert r['op'] == 'upsert' and t['id'] == 'atak-ANDROID-abc' and t['name'] == 'BRAVO'
    assert t['status'] == 'friendly' and t['type'] == 'land' and t['source_type'] == 'atak'
    assert t['heading'] == 45 and t['speed'] == 9.7 and t['latitude'] == 37.5
    assert abs(r['ttl'] - 90) <= 1


def test_parse_hostile_and_spot():
    from gateway.cot import parse_event
    t = parse_event(_xml('a-h-A-M-F', detail='<contact callsign="적기"/>'), NOW)['target']
    assert t['status'] == 'enemy' and t['type'] == 'aircraft'
    t = parse_event(_xml('a-n-S'), NOW)['target']
    assert t['status'] == 'neutral' and t['type'] == 'ship'
    t = parse_event(_xml('a-u-G'), NOW)['target']
    assert t['status'] == 'unidentified' and t['type'] == 'land' and t['name'] == 'DROID-abc'[-8:]
    t = parse_event(_xml('b-m-p-s-m', uid='spot-12345678'), NOW)['target']
    assert t['status'] == 'unidentified' and t['type'] == 'land' and t['name'] == '12345678'


def test_parse_delete():
    from gateway.cot import parse_event
    r = parse_event(_xml('t-x-d-d', uid='del-1', detail='<link uid="ANDROID-abc" relation="none"/>'), NOW)
    assert r == {'op': 'delete', 'id': 'atak-ANDROID-abc'}


def test_parse_rejects():
    from gateway.cot import MAX_EVENT_BYTES, parse_event
    bomb = b'<?xml version="1.0"?><!DOCTYPE e [<!ENTITY a "aaaa">]><event uid="x" type="a-h-G"><point lat="1" lon="1"/></event>'
    assert parse_event(bomb, NOW) is None
    assert parse_event(b'<!entity x>' + _xml(), NOW) is None
    assert parse_event(_xml(detail='<remarks>' + 'a' * MAX_EVENT_BYTES + '</remarks>'), NOW) is None
    assert parse_event(b'<event uid="x"', NOW) is None
    assert parse_event(b'<other uid="x" type="a-h-G"><point lat="1" lon="1"/></other>', NOW) is None
    assert parse_event(_xml('t-x-c-t'), NOW) is None
    assert parse_event(_xml('b-t-f'), NOW) is None
    assert parse_event(_xml(lat=95), NOW) is None
    assert parse_event(_xml(lat='abc'), NOW) is None
    assert parse_event(_xml(uid='athena-n9-c1'), NOW) is None
    assert parse_event(b'\xff\xfe', NOW) is None


def test_parse_ttl_clamped():
    from gateway.cot import parse_event
    assert parse_event(_xml(stale=-50), NOW)['ttl'] == 30
    assert parse_event(_xml(stale=86400), NOW)['ttl'] == 3600
    assert parse_event(_xml(iso='bad'), NOW)['ttl'] == 30


# ── Cot 클래스 ──
import asyncio  # noqa: E402
import socket  # noqa: E402

import pytest  # noqa: E402

from gateway.multicast import ConfigError  # noqa: E402
from gateway.targets import TargetBook  # noqa: E402


def _cot(tmp_path, **kw):
    from gateway.cot import Cot
    book = kw.pop('book', None)
    args = {'contacts': list, 'positions': list, 'removed': list, 'athena': list, **kw}
    return Cot(tmp_path / 'cot.json', TargetBook() if book is None else book, **args)


def _uids(sent):
    return [ET.fromstring(b).get('uid') for b in sent]


def test_validate():
    from gateway.cot import validate
    cfg = validate({})
    assert cfg['group'] == '239.2.3.1' and cfg['port'] == 6969 and cfg['send_athena'] is False and cfg['enabled'] is False
    with pytest.raises(ConfigError):
        validate({'group': '10.0.0.1'})


def test_disabled_opens_no_socket(tmp_path):
    c = _cot(tmp_path)

    async def run():
        await c.start()
    asyncio.run(run())
    assert c.transport is None and c.status()['running'] is False


def test_node_id_is_stable(tmp_path):
    assert _cot(tmp_path).node == _cot(tmp_path).node and len(_cot(tmp_path).node) == 8


def test_received_feeds_book_and_ignores_own(tmp_path):
    book = TargetBook()
    c = _cot(tmp_path, book=book)
    c.received(_xml(detail='<contact callsign="BRAVO"/>'), ('10.0.0.5', 6969))
    assert book.view(None)['atak-ANDROID-abc']['source_type'] == 'atak'
    c.received(position_event(_pos(), c.node, NOW), ('10.0.0.6', 6969))
    assert set(book.view(None)) == {'atak-ANDROID-abc'} and c.dropped == 1
    c.received(_xml('t-x-d-d', uid='d1', detail='<link uid="ANDROID-abc"/>'), ('10.0.0.5', 6969))
    assert book.view(None) == {}
    c.config['receive'] = False
    c.received(_xml(), ('10.0.0.5', 6969))
    assert book.view(None) == {}


def test_cap_new_uids(tmp_path, monkeypatch):
    import gateway.cot as cot
    monkeypatch.setattr(cot, 'MAX_ATAK_TARGETS', 2)
    book = TargetBook()
    c = _cot(tmp_path, book=book)
    for uid in ('A1', 'A2', 'A3'):
        c.received(_xml(uid=uid), ('h', 1))
    assert set(book.view(None)) == {'atak-A1', 'atak-A2'}
    c.received(_xml(uid='A1', lat=36.0), ('h', 1))
    assert book.view(None)['atak-A1']['latitude'] == 36.0
    assert c.status()['atak_targets'] == 2 and c.status()['warning']


def test_object_changed_scope_and_delete(tmp_path):
    sent = []
    c = _cot(tmp_path)
    c._send = sent.append
    c.object_changed(_obj(affiliation='enemy'))
    c.object_changed({**_obj(), 'scope': 'unit'})
    c.object_changed({**_obj(), 'deleted': True})
    types = [ET.fromstring(b).get('type') for b in sent]
    assert types == ['a-h-G', 't-x-d-d', 't-x-d-d']
    sent.clear()
    c.config['send_contacts'] = False
    c.object_changed(_obj())
    c.object_changed({'id': 'l1', 'kind': 'line', 'scope': 'all', 'data': {}})
    c.config['send_positions'] = False
    c.position_changed(_pos())
    assert sent == []
    c.config['send_positions'] = True
    c.position_changed(_pos())
    assert _uids(sent) == [f'athena-{c.node}-pos-u1']


def test_sync_all_sends_live_removed_and_athena(tmp_path):
    sent = []
    targets = [{'id': 't1', 'latitude': 37, 'longitude': 125, 'status': 'enemy'},
               {'id': 'atak-x', 'latitude': 37, 'longitude': 125}, {'id': 'mobile-y', 'latitude': 37, 'longitude': 125}]
    c = _cot(tmp_path, contacts=lambda: [_obj()], removed=lambda: ['c9'], positions=lambda: [_pos()], athena=lambda: targets)
    c.config['send_athena'] = True
    c._send = sent.append
    c.sync_all()  # 이벤트 루프 밖이면 모두 바로 보낸다
    n = c.node
    assert set(_uids(sent)) == {f'athena-{n}-c1', f'athena-{n}-c9-del', f'athena-{n}-pos-u1', f'athena-{n}-t-t1'}


def test_loopback_roundtrip(tmp_path):
    """실제 소켓: 자기 것은 되돌아와도 안 들어가고, 다른 단말의 SA 는 들어온다 (멀티캐스트를 못 쓰면 건너뛴다)."""
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    probe.bind(('', 0))
    port = probe.getsockname()[1]
    probe.close()
    book = TargetBook()
    c = _cot(tmp_path, book=book, positions=lambda: [_pos()])

    async def run():
        st = await c.configure({'enabled': True, 'port': port})
        if not st['running']:
            pytest.skip(f"멀티캐스트 불가: {st['error']}")
        await asyncio.sleep(0.2)
        assert book.view(None) == {}  # 연결 때 보낸 내 위치가 되돌아와도 안 들어감
        out = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        out.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 1)
        out.sendto(_xml(uid='ANDROID-zz'), ('239.2.3.1', port))
        out.close()
        for _ in range(40):
            if 'atak-ANDROID-zz' in book.view(None):
                break
            await asyncio.sleep(0.05)
        c.stop()
    asyncio.run(run())
    assert 'atak-ANDROID-zz' in book.view(None) and c.tx >= 1


# ── 게이트웨이 연결 · /api/cot ──
from test_app import auth_header, env  # noqa: E402,F401  (픽스처 재사용)


def test_api_admin_only_and_validation(env):  # noqa: F811
    flag = auth_header(env, 'flag')
    assert env.get('/api/cot', headers=flag).json()['config']['group'] == '239.2.3.1'
    assert env.put('/api/cot', headers=flag, json={'enabled': False}).status_code == 403
    env.store.set_role('flag', 'admin')
    admin = auth_header(env, 'flag')
    assert env.put('/api/cot', headers=admin, json={'group': '10.0.0.1'}).status_code == 400
    res = env.put('/api/cot', headers=admin, json={'enabled': False, 'port': 6970, 'send_athena': True})
    assert res.status_code == 200 and res.json()['config']['port'] == 6970 and not res.json()['running']
    assert env.get('/api/cot', headers=admin).json()['config']['send_athena'] is True


def test_object_changes_reach_cot(env):  # noqa: F811
    sent = []
    cot = env.app.state.cot
    cot._send = sent.append
    k2 = auth_header(env, 'k2')
    body = {'kind': 'contact', 'scope': 'all', 'data': {'geom': {'type': 'Point', 'coordinates': [126.0, 37.4]}, 'affiliation': 'enemy'}}
    assert env.put('/api/objects/c-1', headers=k2, json=body).status_code == 200
    assert env.delete('/api/objects/c-1', headers=k2).status_code == 200
    assert [ET.fromstring(b).get('type') for b in sent] == ['a-h-G', 't-x-d-d']
    sent.clear()
    assert env.post('/api/me/pos', headers=k2, json={'lat': 37.4, 'lon': 126.0}).status_code == 200
    assert _uids(sent) == [f'athena-{cot.node}-pos-' + env.store.list_users()[[u['username'] for u in env.store.list_users()].index('k2')]['id']]


def test_sync_skips_old_positions(tmp_path):
    """오래전에 끊긴 팀원 위치를 ATAK 에 현재 위치처럼 계속 보내지 않는다."""
    import time
    sent = []
    now_ms = int(time.time() * 1000)
    fresh, old = _pos(user_id='u1', t=now_ms), _pos(user_id='u2', t=now_ms - 3600_000)
    c = _cot(tmp_path, positions=lambda: [fresh, old])
    c._send = sent.append
    c.sync_all()
    assert _uids(sent) == [f'athena-{c.node}-pos-u1']


def test_refresh_prune_keeps_multicast_peer_ttl(tmp_path):
    """CoT 재전송의 표적 정리가 ATHENA 멀티캐스트 표적(만료 초 없음)을 기본 60초보다 일찍 내리지 않는다."""
    import time
    from gateway.multicast import PEER_TTL_S
    book = TargetBook()
    book.peer_upsert({'id': 'mobile-p1', 'latitude': 37, 'longitude': 126}, time.time() - 40)
    c = _cot(tmp_path, book=book)
    c.refresh_s = 0.01

    async def run():
        c.transport = type('T', (), {'close': lambda self: None, 'sendto': lambda self, *a: None})()
        task = asyncio.create_task(c._refresh_loop())
        await asyncio.sleep(0.05)
        task.cancel()
    asyncio.run(run())
    assert PEER_TTL_S > 40 and 'mobile-p1' in book.view(None)
