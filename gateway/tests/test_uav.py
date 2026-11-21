import random

import pytest

from gateway.auth import hash_password
from gateway.store import Store
from gateway.uav import SENSOR_M, UavError, UavSim, offset

ROUTE = [[126.0, 37.5], [126.02, 37.5]]  # 동쪽으로 약 1.77km


@pytest.fixture
def sim(tmp_path):
    store = Store(tmp_path / 'm.db')
    store.add_unit('A', '1중대', 'company', callsign='독수리')
    store.add_user('u1', '1중대장', 'A', hash_password('test-password-1'), '독수리 6', 'leader')
    s = UavSim(store, rng=random.Random(1))
    s.user = store.get_user_by_username('u1')
    return s


def test_route_needs_two_points(sim):
    with pytest.raises(UavError):
        sim.launch(sim.user, [[126.0, 37.5]], now=0)


def test_enemies_are_hidden_beside_the_route(sim):
    sortie = sim.launch(sim.user, ROUTE, now=0)
    enemies = sim.sorties[sortie['id']].enemies
    assert 3 <= len(enemies) <= 6
    for e in enemies:
        assert 37.49 < e.lat < 37.51  # 경로 양옆 폭 안
    assert 'enemies' not in sortie  # 정답 위치는 단말에 보내지 않는다


def test_drone_flies_along_route_and_finishes(sim):
    sortie = sim.launch(sim.user, ROUTE, now=0)
    sim.tick(now=10)
    s = sim.view()[0]
    assert s['state'] == 'flying'
    assert s['pos'][0] > 126.0 and s['heading'] == 90
    assert 0 < s['progress'] < 1
    sim.tick(now=10_000)
    s = sim.view()[0]
    assert s['state'] == 'done' and s['progress'] == 1
    assert s['pos'] == ROUTE[-1]
    assert sortie['id'] == s['id']


def test_enemy_in_sensor_range_becomes_contact_once(sim):
    sortie = sim.launch(sim.user, ROUTE, now=0)
    st = sim.sorties[sortie['id']]
    st.enemies = st.enemies[:1]
    e = st.enemies[0]
    e.lon, e.lat = offset(126.01, 37.5, 0, SENSOR_M * 0.5)  # 경로 중간, 센서 반경 안
    e.speed_kmh = 0
    sim.tick(now=5)
    assert sim.store.live_objects('contact') == []  # 아직 멀다
    created = sim.tick(now=40)  # 25m/s × 40s = 1km → 중간 통과
    assert len(created) == 1
    c = created[0]
    assert c['kind'] == 'contact' and c['author_id'] == sim.user['id']
    assert c['data']['affiliation'] == 'enemy' and c['data']['uav'] == sortie['id']
    assert sim.view()[0]['detected'] == 1
    assert sim.tick(now=45) == []  # 같은 적을 다시 올리지 않는다


def test_stop_and_expire(sim):
    a = sim.launch(sim.user, ROUTE, now=0)
    assert sim.stop(sim.user, a['id'], now=1)
    assert sim.view()[0]['state'] == 'done'
    sim.tick(now=10_000)
    assert sim.view() == []
    assert not sim.stop(sim.user, 'nope', now=1)
