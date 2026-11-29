import pytest

from gateway.auth import hash_password
from gateway.store import Store
from gateway.geo import offset
from gateway.uav import SENSOR_M, UavError, UavSim

ROUTE = [[126.0, 37.5], [126.02, 37.5]]  # 동쪽으로 약 1.77km
MID = (126.01, 37.5)                      # 경로 중간 (출발 약 880m)


@pytest.fixture
def sim(tmp_path):
    store = Store(tmp_path / 'm.db')
    store.add_unit('A', '1중대', 'company', callsign='독수리')
    store.add_user('u1', '1중대장', 'A', hash_password('test-password-1'), '독수리 6', 'leader')
    s = UavSim(store, targets=lambda: s.athena)
    s.athena = []
    s.user = store.get_user_by_username('u1')
    return s


def contact(sim, oid, lonlat, affiliation='enemy'):
    data = {'geom': {'type': 'Point', 'coordinates': list(lonlat)}, 'label': '적 소총분대', 'affiliation': affiliation}
    return sim.store.put_object(sim.user, oid, 'contact', data, 'all')[0]


def tasks(sim):
    return sim.store.live_objects('task')


def test_route_needs_two_points(sim):
    with pytest.raises(UavError):
        sim.launch(sim.user, [[126.0, 37.5]], now=0)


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


def test_no_fake_targets_are_created(sim):
    sim.launch(sim.user, ROUTE, now=0)
    sim.tick(now=10_000)
    assert sim.store.live_objects('contact') == []
    assert '탐지 0건' in tasks(sim)[0]['data']['debrief']['summary']


def test_existing_enemy_contact_in_range_is_confirmed_once(sim):
    near = contact(sim, 'c-near', offset(*MID, 0, SENSOR_M * 0.5))
    contact(sim, 'c-far', offset(*MID, 0, SENSOR_M * 3))
    contact(sim, 'c-friend', MID, affiliation='friendly')
    sim.launch(sim.user, ROUTE, now=0)
    assert sim.tick(now=5) == []  # 아직 멀다
    changed = sim.tick(now=60)  # 19.4m/s × 60s ≈ 1.2km → 중간 통과
    assert [o['id'] for o in changed] == ['c-near']
    seen = sim.store.get_object('c-near')['data']
    assert seen['uav_seen']['by'] == 'UAV-01' and seen['observed_at'] != near['data'].get('observed_at')
    assert sim.view()[0]['detected'] == 1
    assert sim.tick(now=65) == []  # 같은 표적을 다시 세지 않는다
    sim.tick(now=10_000)
    summary = tasks(sim)[0]['data']['debrief']['summary']
    assert near['data']['tn'] in summary and '탐지 1건' in summary


def test_athena_target_in_range_is_listed_in_result(sim):
    lon, lat = MID
    sim.athena = [{'id': 'T-031', 'tn': 'T031', 'status': 'enemy', 'longitude': lon, 'latitude': lat},
                  {'id': 'F-1', 'tn': 'F001', 'status': 'friendly', 'longitude': lon, 'latitude': lat}]
    sim.launch(sim.user, ROUTE, now=0)
    sim.tick(now=10_000)
    assert sim.view()[0]['detected'] == 1
    assert 'T031' in tasks(sim)[0]['data']['debrief']['summary']


def test_launch_registers_an_active_recon_task(sim):
    sortie = sim.launch(sim.user, ROUTE, now=0, target_id='M0001')
    [task] = tasks(sim)
    assert task['data']['status'] == 'active' and task['data']['mtype'] == 'recon'
    assert task['data']['target_id'] == 'M0001'
    assert sortie['callsign'] in task['data']['title'] and sortie['task_id'] == task['id']


def test_finished_task_is_reported_and_kept(sim):
    sim.launch(sim.user, ROUTE, now=0)
    sim.tick(now=10_000)
    [task] = tasks(sim)
    assert task['data']['status'] == 'reported' and task['data']['debrief']['outcome'] == 'success'
    sim.tick(now=100_000)  # 드론은 지도에서 사라져도 임무 기록은 남는다
    assert sim.view() == [] and [t['data']['status'] for t in tasks(sim)] == ['reported']


def test_stop_is_partial_and_permissions(sim):
    a = sim.launch(sim.user, ROUTE, now=0)
    assert sim.stop(sim.user, a['id'], now=1)
    assert sim.view()[0]['state'] == 'done'
    assert tasks(sim)[0]['data']['debrief']['outcome'] == 'partial'
    assert not sim.stop(sim.user, 'nope', now=1)
