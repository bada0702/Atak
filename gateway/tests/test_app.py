import time

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from gateway.app import create_app
from gateway.auth import hash_password
from gateway.config import Settings
from gateway.store import Store

PASSWORD = 'test-password-1'
AO_INSIDE = {'id': 'T-031', 'tn': 'T031', 'status': 'unidentified', 'latitude': 37.44, 'longitude': 125.99,
             'speed': 22, 'heading': 330, 'track_info': {'x': 1}}
AO_OUTSIDE = {'id': 'E-900', 'status': 'enemy', 'latitude': 38.6, 'longitude': 124.6}


@pytest.fixture
def env(tmp_path):
    store = Store(tmp_path / 'm.db')
    store.add_unit('FLAG', '기함', 'vessel', callsign='해송', ao=(37.402, 125.977, 30))
    store.add_unit('K2', '고속정 K-2', 'vessel', parent_id='FLAG', callsign='갈매기 1')
    store.add_unit('K3', '고속정 K-3', 'vessel', parent_id='FLAG', callsign='갈매기 2')
    store.add_user('k2', 'K-2 정장', 'K2', hash_password(PASSWORD), '갈매기 1', 'leader')
    store.add_user('k2m', 'K-2 대원', 'K2', hash_password(PASSWORD), '갈매기 1-1', 'member')
    store.add_user('k3', 'K-3 정장', 'K3', hash_password(PASSWORD), '갈매기 2', 'leader')
    store.add_user('flag', '기함 작전관', 'FLAG', hash_password(PASSWORD), '해송', 'leader')
    settings = Settings(athena_url='http://127.0.0.1:1', data_dir=tmp_path, app_dist=tmp_path / 'none',
                        profiles={'lte': 0.02, 'sat': 0.05})
    app = create_app(settings, store=store, start_upstream=False)
    app.state.book.replace_all([AO_INSIDE, AO_OUTSIDE])
    with TestClient(app) as client:
        client.store, client.book, client.app = store, app.state.book, app
        yield client


def login(client, password=PASSWORD, username='k2'):
    return client.post('/api/auth/login', json={'username': username, 'password': password})


def auth_header(client, username='k2'):
    return {'Authorization': f'Bearer {login(client, username=username).json()["token"]}'}


def test_login_returns_unit_and_inherited_area(env):
    body = login(env).json()
    assert body['user']['callsign'] == '갈매기 1'
    assert body['unit']['echelon_ko'] == '함정'
    assert body['ao']['from_unit'] == 'FLAG'
    assert 'password_hash' not in body['user']


def test_wrong_password_and_lockout(env):
    for _ in range(5):
        assert login(env, 'nope').status_code == 401
    assert login(env).status_code == 429


def test_everything_needs_a_token(env):
    assert env.get('/api/targets').status_code == 401
    assert env.get('/api/me', headers={'Authorization': 'Bearer junk'}).status_code == 401
    assert env.get('/tiles/vector/1/0/0').status_code == 401


def test_targets_are_filtered_to_the_area_and_stripped(env):
    targets = env.get('/api/targets', headers=auth_header(env)).json()
    assert [t['id'] for t in targets] == ['T-031']
    assert 'track_info' not in targets[0]


def test_revoked_token_stops_working(env):
    headers = auth_header(env)
    assert env.get('/api/me', headers=headers).status_code == 200
    env.store.revoke_tokens('k2')
    assert env.get('/api/me', headers=headers).status_code == 401


def test_bad_tile_coordinates_are_rejected(env):
    headers = auth_header(env)
    assert env.get('/tiles/vector/3/8/0', headers=headers).status_code == 404
    assert env.get('/tiles/other/1/0/0', headers=headers).status_code == 404


def test_unit_roster_shows_chain_and_siblings(env):
    body = env.get('/api/units', headers=auth_header(env)).json()
    assert [u['id'] for u in body['chain']] == ['K2', 'FLAG']
    assert [u['id'] for u in body['siblings']] == ['K3']


def test_athena_relay_is_read_only_and_allowlisted(env, monkeypatch):
    calls = []

    class FakeResponse:
        status_code = 200

        def json(self):
            return {'orders': []}

    async def fake_get(url, **kw):
        calls.append(url)
        return FakeResponse()

    monkeypatch.setattr(env.app.state.http, 'get', fake_get)
    headers = auth_header(env)
    assert env.get('/api/athena/orders', headers=headers).json() == {'orders': []}
    assert env.get('/api/athena/orders', headers=headers).status_code == 200
    assert calls == ['http://127.0.0.1:1/api/v1/orders'], '10초 안의 같은 요청은 저장본을 쓴다'
    assert env.get('/api/athena/targets', headers=headers).status_code == 404
    assert env.get('/api/athena/channels/../x/history', headers=headers).status_code == 404
    assert env.get('/api/athena/orders').status_code == 401


def test_set_ao_clears_to_parent(env):
    env.store.set_ao('FLAG', None)
    assert env.store.effective_ao('K2') is None
    targets = env.get('/api/targets', headers=auth_header(env)).json()
    assert sorted(t['id'] for t in targets) == ['E-900', 'T-031']


def test_websocket_sends_snapshot_then_only_changes(env):
    token = login(env).json()['token']
    with env.websocket_connect('/ws') as ws:
        ws.send_json({'op': 'auth', 'token': token, 'profile': 'sat'})
        hello = ws.receive_json()
        assert hello['op'] == 'hello' and hello['profile'] == 'sat'
        snap = ws.receive_json()
        assert snap['op'] == 'snapshot' and [t['id'] for t in snap['targets']] == ['T-031']
        assert ws.receive_json()['op'] == 'status'

        env.book.upsert({**AO_INSIDE, 'latitude': 37.45})
        env.book.upsert({'id': 'NEW', 'latitude': 37.41, 'longitude': 125.98})
        delta = ws.receive_json()
        assert delta['op'] == 'delta'
        assert {'id': 'T-031', 'latitude': 37.45} in delta['upd']
        assert any(u['id'] == 'NEW' and 'longitude' in u for u in delta['upd'])

        env.book.delete('NEW')
        assert ws.receive_json()['rm'] == ['NEW']


def test_websocket_ping_pong_health_check(env):
    """LTE 헬스체크(설계 4.1): {"op":"ping","t":...} → {"op":"pong","t":...} (송신 루프가 보낸다)"""
    token = login(env).json()['token']
    with env.websocket_connect('/ws') as ws:
        ws.send_json({'op': 'auth', 'token': token, 'profile': 'sat'})
        assert ws.receive_json()['op'] == 'hello'
        assert ws.receive_json()['op'] == 'snapshot'
        assert ws.receive_json()['op'] == 'status'
        ws.send_json({'op': 'ping', 't': 12345})
        got = None
        for _ in range(5):
            msg = ws.receive_json()
            if msg.get('op') == 'pong':
                got = msg
                break
        assert got == {'op': 'pong', 't': 12345}
        # ping 에 t 가 없어도 응답한다
        ws.send_json({'op': 'ping'})
        got = None
        for _ in range(5):
            msg = ws.receive_json()
            if msg.get('op') == 'pong':
                got = msg
                break
        assert got == {'op': 'pong', 't': None}


def test_websocket_rejects_missing_or_bad_token(env):
    with env.websocket_connect('/ws') as ws:
        ws.send_json({'op': 'auth', 'token': 'junk'})
        with pytest.raises(WebSocketDisconnect) as e:
            ws.receive_json()
    assert e.value.code == 4401


def test_task_lifecycle_and_permissions(env):
    flag, k2, k2m, k3 = auth_header(env, 'flag'), auth_header(env, 'k2'), auth_header(env, 'k2m'), auth_header(env, 'k3')
    st = lambda who, status, **extra: env.post('/api/objects/t-1/status', headers=who, json={'status': status, **extra})
    # 제목 없는 임무·모르는 임무 종류는 거절
    assert env.put('/api/objects/t-bad', headers=k2, json={'kind': 'task', 'data': {}}).status_code == 400
    assert env.put('/api/objects/t-bad', headers=k2,
                   json={'kind': 'task', 'data': {'title': 'x', 'mtype': 'nuke'}}).status_code == 400
    res = env.put('/api/objects/t-1', headers=k2, json={'kind': 'task', 'data': {
        'title': '초계선 ALPHA 감시', 'mtype': 'surveil', 'purpose': '미식별 접촉 감시', 'assignee_unit': 'K2', 'status': 'done'}})
    assert res.status_code == 200
    assert res.json()['data']['status'] == 'draft'  # 만들 때 상태는 서버가 정한다

    # 단계를 건너뛸 수 없다 (검토 전에 수행 불가)
    assert st(k2m, 'active').status_code == 400
    # 검토 요청은 만든 사람·지휘자, 검토·승인은 상위 지휘자만 (자기 임무는 스스로 승인 못 한다)
    assert st(k2m, 'review').status_code == 403
    assert st(k2, 'review').status_code == 200
    assert st(k2, 'reviewed').status_code == 403
    assert st(k3, 'reviewed').status_code == 403
    assert st(flag, 'rejected', note='목적 보완').status_code == 200
    assert st(k2, 'review').status_code == 200
    assert st(flag, 'reviewed').status_code == 200
    assert st(k2, 'plan').status_code == 200
    assert st(k2, 'approved').status_code == 403
    assert st(flag, 'approved').status_code == 200

    # 임무를 받은 제대 대원은 접수·수행·종료·복귀·결과 보고만
    assert st(k2m, 'accepted').status_code == 200
    assert st(k2m, 'cancelled').status_code == 403
    # 관계없는 제대는 못 바꾼다
    assert st(k3, 'active').status_code == 403
    # 요청 전용 상태는 임무에 쓸 수 없다
    assert st(flag, 'denied').status_code == 400

    # 고쳐도 상태·기록은 유지되고, 변경 이력이 남는다
    env.put('/api/objects/t-1', headers=k2, json={'kind': 'task', 'data': {
        'title': '초계선 ALPHA 감시 (연장)', 'mtype': 'surveil', 'assignee_unit': 'K2',
        'plan': {'depart': '2026-11-15T09:00', 'rtb': '2026-11-15T15:00'},
        'team': [{'name': '갈매기 1-1', 'role': '감시'}], 'debrief': {'outcome': 'success', 'summary': '위조'}}})
    obj = env.store.get_object('t-1')
    assert obj['data']['status'] == 'accepted'
    assert obj['data']['log'][-1]['status'] == 'edit' and '계획' in obj['data']['log'][-1]['note']
    assert 'debrief' not in obj['data']  # 결과 보고는 전용 경로로만

    # 수행 중 진행 보고 → 종료 → 복귀 → 결과 보고
    assert st(k2m, 'active').status_code == 200
    assert st(k2m, 'active', note='감시 구역 도착').status_code == 200
    assert st(k2m, 'reported', debrief={'outcome': 'success', 'summary': '이상 없음'}).status_code == 400  # 종료 전
    assert st(k2m, 'done').status_code == 200
    assert st(k2m, 'returned').status_code == 200
    assert st(k2m, 'reported').status_code == 400  # 결과 내용이 필요하다
    assert st(k2m, 'reported', debrief={'outcome': 'bogus', 'summary': 'x'}).status_code == 400
    res = st(k2m, 'reported', debrief={'outcome': 'partial', 'summary': '접촉 1건 식별', 'target_update': '어선으로 식별'})
    assert res.status_code == 200
    data = res.json()['data']
    assert data['status'] == 'reported' and data['debrief']['outcome'] == 'partial' and data['debrief']['by']

    # 삭제는 만든 사람·지휘자만
    assert env.delete('/api/objects/t-1', headers=k2m).status_code == 403
    assert env.delete('/api/objects/t-1', headers=flag).status_code == 200
    assert env.store.get_object('t-1')['deleted']


def test_password_net_create_join_kick_delete(env):
    flag, k2, k3 = auth_header(env, 'flag'), auth_header(env, 'k2'), auth_header(env, 'k3')
    # 비밀번호 없이·짧게(8자 미만)는 못 만든다
    assert env.post('/api/nets', headers=flag, json={'name': '작전망'}).status_code == 422
    assert env.post('/api/nets', headers=flag, json={'name': '작전망', 'password': '12'}).status_code == 422
    assert env.post('/api/nets', headers=flag, json={'name': '작전망', 'password': 'alpha-7'}).status_code == 422
    net_id = env.post('/api/nets', headers=flag, json={'name': '작전망', 'password': 'alpha-7x'}).json()['id']
    listed = {n['id']: n for n in env.get('/api/nets', headers=k2).json()['nets']}
    assert listed[net_id]['joined'] is False and 'password_hash' not in listed[net_id]

    # 참가 전에는 송신·기록 조회 불가, 틀린 비밀번호도 불가
    msg = {'kind': 'msg', 'data': {'channel': f'net:{net_id}', 'text': '감도 확인'}}
    assert env.put('/api/objects/m-x', headers=k2, json=msg).status_code == 403
    assert env.post(f'/api/nets/{net_id}/join', headers=k2, json={'password': 'nope'}).status_code == 403
    assert env.post(f'/api/nets/{net_id}/join', headers=k2, json={'password': 'alpha-7x'}).status_code == 200
    assert env.put('/api/objects/m-1', headers=k2, json=msg).status_code == 200

    # 참여하지 않은 k3 에게는 교신이 가지 않는다
    k3_items = env.get('/api/objects', headers=k3).json()['items']
    assert not any(o['id'] == 'm-1' for o in k3_items)
    assert [o['id'] for o in env.get(f'/api/nets/{net_id}/history', headers=flag).json()['items']] == ['m-1']

    # 망 관리자만 추가·내보내기
    k3_id = env.store.list_users()[[u['username'] for u in env.store.list_users()].index('k3')]['id']
    assert env.post(f'/api/nets/{net_id}/members', headers=k2, json={'user_id': k3_id}).status_code == 403
    assert env.post(f'/api/nets/{net_id}/members', headers=flag, json={'user_id': k3_id}).status_code == 200
    assert env.delete(f'/api/nets/{net_id}/members/{k3_id}', headers=flag).status_code == 200
    assert not env.store.is_net_member(net_id, k3_id)

    # 개별 교신 삭제: 보낸 사람·지휘자만, 지운 교신은 망 기록에서 빠진다
    assert env.put('/api/objects/m-2', headers=k2, json=msg).status_code == 200
    assert env.delete('/api/objects/m-2', headers=k3).status_code == 403
    assert env.delete('/api/objects/m-2', headers=k2).status_code == 200
    assert [o['id'] for o in env.get(f'/api/nets/{net_id}/history', headers=flag).json()['items']] == ['m-1']

    # 삭제는 망 관리자만, 교신도 함께 지운다
    assert env.delete(f'/api/nets/{net_id}', headers=k2).status_code == 403
    assert env.delete(f'/api/nets/{net_id}', headers=flag).json()['removed_messages'] == 1
    assert env.store.get_object('m-1')['deleted']
    assert env.get('/api/nets', headers=flag).json()['nets'] == []


def test_leader_adds_and_removes_units_under_own_unit(env):
    flag, k2 = auth_header(env, 'flag'), auth_header(env)
    made = env.post('/api/units', headers=flag, json={'name': '검색반', 'echelon': 'team', 'parent_id': 'K2'})
    assert made.status_code == 200
    uid = made.json()['unit']['id']
    assert uid in [u['id'] for u in env.get('/api/units', headers=flag).json()['all']]
    # 대원은 못 만들고, 지휘자도 남의 제대 아래나 최상위에는 못 만든다
    assert env.post('/api/units', headers=auth_header(env, 'k2m'), json={'name': 'x', 'echelon': 'team', 'parent_id': 'K2'}).status_code == 403
    assert env.post('/api/units', headers=k2, json={'name': 'x', 'echelon': 'team', 'parent_id': 'K3'}).status_code == 403
    assert env.post('/api/units', headers=k2, json={'name': 'x', 'echelon': 'team'}).status_code == 403
    assert env.post('/api/units', headers=k2, json={'name': 'x', 'echelon': 'nope', 'parent_id': 'K2'}).status_code == 400
    # 자기 제대·남의 제대는 못 지운다. 팀원이 있는 제대를 지우면 팀원은 상위 제대로 옮겨진다
    assert env.delete('/api/units/K2', headers=k2).status_code == 403
    gone = env.delete('/api/units/K3', headers=flag)
    assert gone.status_code == 200 and gone.json()['moved_to'] == 'FLAG' and gone.json()['members'] == 1
    assert login(env, username='k3').json()['unit']['id'] == 'FLAG'
    assert env.delete('/api/units/FLAG', headers=flag).status_code == 403
    assert env.delete(f'/api/units/{uid}?move_to=K2', headers=auth_header(env, 'k2m')).status_code == 403
    assert env.delete(f'/api/units/{uid}', headers=auth_header(env, 'k2m')).status_code == 403
    assert env.delete(f'/api/units/{uid}', headers=k2).status_code == 200
    assert uid not in [u['id'] for u in env.get('/api/units', headers=flag).json()['all']]


def test_edit_member_and_unit(env):
    flag, k2 = auth_header(env, 'flag'), auth_header(env)
    members = {m['username']: m for m in env.get('/api/team/members', headers=flag).json()}
    # 팀원: 이름·호출부호·소속·역할·비밀번호
    res = env.patch(f"/api/team/members/{members['k2m']['id']}", headers=k2,
                    json={'display_name': '새 이름', 'callsign': '갈매기 1-9', 'role': 'leader', 'password': 'new-password-9'})
    assert res.status_code == 200 and res.json()['member']['display_name'] == '새 이름'
    assert login(env, username='k2m').status_code == 401
    assert login(env, password='new-password-9', username='k2m').json()['user']['role'] == 'leader'
    # 남의 제대 팀원·남의 제대로 옮기기·관리자 승격은 안 된다
    assert env.patch(f"/api/team/members/{members['k3']['id']}", headers=k2, json={'display_name': 'x'}).status_code == 403
    assert env.patch(f"/api/team/members/{members['k2m']['id']}", headers=k2, json={'unit_id': 'K3'}).status_code == 403
    assert env.patch(f"/api/team/members/{members['k2m']['id']}", headers=k2, json={'role': 'admin'}).status_code == 403
    assert env.patch(f"/api/team/members/{members['k2m']['id']}", headers=flag, json={'unit_id': 'K3'}).json()['member']['unit_id'] == 'K3'
    # 제대: 이름·호출부호, 상위 제대 이동과 순환 방지
    assert env.patch('/api/units/K2', headers=k2, json={'name': '고속정 K-2 (개명)', 'callsign': '독수리'}).json()['unit']['name'] == '고속정 K-2 (개명)'
    assert env.patch('/api/units/K3', headers=k2, json={'name': 'x'}).status_code == 403
    assert env.patch('/api/units/K2', headers=k2, json={'parent_id': 'K3'}).status_code == 403
    assert env.patch('/api/units/K3', headers=flag, json={'parent_id': 'K2'}).json()['unit']['parent_id'] == 'K2'
    assert env.patch('/api/units/K2', headers=flag, json={'parent_id': 'K3'}).status_code == 400


def test_personal_settings(env):
    k2m = auth_header(env, 'k2m')
    # 이름·호출부호는 누구나
    res = env.patch('/api/me', headers=k2m, json={'display_name': '김대원', 'callsign': '참새'})
    assert res.status_code == 200 and res.json()['user']['callsign'] == '참새'
    # 아이디·비밀번호는 현재 비밀번호 확인
    assert env.patch('/api/me', headers=k2m, json={'username': 'sparrow'}).status_code == 403
    assert env.patch('/api/me', headers=k2m, json={'username': 'k2', 'current_password': PASSWORD}).status_code == 400
    assert env.patch('/api/me', headers=k2m, json={'new_password': 'short', 'current_password': PASSWORD}).status_code == 400
    res = env.patch('/api/me', headers=k2m, json={'username': 'sparrow', 'new_password': 'brand-new-pass', 'current_password': PASSWORD})
    assert res.status_code == 200 and res.json()['user']['username'] == 'sparrow'
    assert env.get('/api/me', headers=k2m).status_code == 401           # 옛 토큰은 끊긴다
    fresh = {'Authorization': f"Bearer {res.json()['token']}"}
    assert env.get('/api/me', headers=fresh).status_code == 200          # 이 단말은 새 토큰으로 유지
    assert login(env, password='brand-new-pass', username='sparrow').status_code == 200
    # 대원: 보직은 못 올린다. 소속 변경은 요청만 걸리고 옮겨 갈 제대 지휘자가 승인해야 바뀐다
    assert env.patch('/api/me', headers=fresh, json={'role': 'leader'}).status_code == 403
    asked = env.patch('/api/me', headers=fresh, json={'unit_id': 'K3'}).json()
    assert asked['unit']['id'] == 'K2' and asked['user']['pending_unit_id'] == 'K3'
    k2, k3, flag = auth_header(env), auth_header(env, 'k3'), auth_header(env, 'flag')
    sid = asked['user']['id']
    rows = {m['id']: m for m in env.get('/api/team/members', headers=k3).json()}
    assert rows[sid]['approvable'] and rows[sid]['pending_unit_name'] == '고속정 K-3'
    assert not {m['id']: m for m in env.get('/api/team/members', headers=k2).json()}[sid]['approvable']
    assert env.post(f'/api/team/members/{sid}/join', headers=k2, json={'approve': True}).status_code == 403
    assert env.post(f'/api/team/members/{sid}/join', headers=fresh, json={'approve': True}).status_code == 403
    # 거절하면 그대로, 다시 요청해 승인하면 옮겨진다. 지금 소속을 다시 고르면 요청 취소
    assert env.post(f'/api/team/members/{sid}/join', headers=k3, json={'approve': False}).json()['member']['unit_id'] == 'K2'
    env.patch('/api/me', headers=fresh, json={'unit_id': 'K3'})
    assert env.patch('/api/me', headers=fresh, json={'unit_id': 'K2'}).json()['user']['pending_unit_id'] is None
    env.patch('/api/me', headers=fresh, json={'unit_id': 'K3'})
    assert env.post(f'/api/team/members/{sid}/join', headers=k3, json={'approve': True}).json()['member']['unit_id'] == 'K3'
    assert env.post(f'/api/team/members/{sid}/join', headers=k3, json={'approve': True}).status_code == 400
    # 지휘자: 보직 올리기 불가. 자기 계통 밖은 승인 뒤 대원으로 편입, 계통 안에서는 바로 옮기고 지휘자 유지
    assert env.patch('/api/me', headers=flag, json={'role': 'admin'}).status_code == 403
    out = env.patch('/api/me', headers=k2, json={'unit_id': 'K3'}).json()
    assert out['unit']['id'] == 'K2' and out['user']['pending_unit_id'] == 'K3' and out['user']['role'] == 'leader'
    joined = env.post(f"/api/team/members/{out['user']['id']}/join", headers=flag, json={'approve': True}).json()
    assert joined['member']['unit_id'] == 'K3' and joined['member']['role'] == 'member'
    moved = env.patch('/api/me', headers=flag, json={'unit_id': 'K3'})
    assert moved.status_code == 200 and moved.json()['unit']['id'] == 'K3' and moved.json()['user']['role'] == 'leader'


def test_delete_top_unit_moves_members_and_promotes_children(env):
    env.store.add_unit('HQ', '본부', 'command')
    env.store.add_user('boss', '관리자', 'HQ', hash_password(PASSWORD), None, 'admin')
    boss = auth_header(env, 'boss')
    # 지휘자는 최상위 제대를 못 지운다. 팀원이 있는데 옮길 곳이 없으면 거부
    assert env.delete('/api/units/FLAG', headers=auth_header(env, 'flag')).status_code == 403
    assert env.delete('/api/units/FLAG', headers=boss).status_code == 400
    res = env.delete('/api/units/FLAG?move_to=HQ', headers=boss)
    assert res.status_code == 200 and res.json()['moved_to'] == 'HQ' and res.json()['children'] == 2
    units = {u['id']: u for u in env.get('/api/units', headers=boss).json()['all']}
    assert 'FLAG' not in units and units['K2']['parent_id'] is None and units['K3']['parent_id'] is None
    assert login(env, username='flag').json()['unit']['id'] == 'HQ'


def test_combat_reports_are_validated(env):
    k2 = auth_header(env)
    bda = {'target_id': 'T-031', 'target_name': '미식별 고속정', 'result': 'destroyed', 'friendly': 'light', 'casualties': 2}
    res = env.put('/api/objects/b-1', headers=k2, json={'kind': 'bda', 'data': bda, 'scope': 'unit'})
    assert res.status_code == 200 and res.json()['data']['casualties'] == 2
    assert env.put('/api/objects/b-2', headers=k2, json={'kind': 'bda', 'data': {**bda, 'result': 'vaporized'}}).status_code == 400
    assert env.put('/api/objects/b-3', headers=k2, json={'kind': 'bda', 'data': {**bda, 'casualties': -1}}).status_code == 400
    ready = {'unit_id': 'K2', 'unit_name': '고속정 K-2', 'present': 9, 'total': 12, 'ammo': 60, 'fuel': 45, 'equipment': 'limited'}
    assert env.put('/api/objects/r-1', headers=k2, json={'kind': 'ready', 'data': ready, 'scope': 'unit'}).status_code == 200
    assert env.put('/api/objects/r-2', headers=k2, json={'kind': 'ready', 'data': {**ready, 'present': 13}}).status_code == 400
    assert env.put('/api/objects/r-3', headers=k2, json={'kind': 'ready', 'data': {**ready, 'ammo': 140}}).status_code == 400
    assert env.put('/api/objects/r-4', headers=k2, json={'kind': 'ready', 'data': {**ready, 'equipment': 'great'}}).status_code == 400


def test_thumbnail_must_be_a_small_jpeg_data_uri(env):
    k2 = auth_header(env)
    base = {'geom': {'type': 'Point', 'coordinates': [125.99, 37.44]}, 'label': '현장 사진'}
    good = 'data:image/jpeg;base64,' + 'A' * 400
    assert env.put('/api/objects/c-th1', headers=k2, json={'kind': 'contact', 'data': {**base, 'thumb': good}}).json()['data']['thumb'] == good
    for bad in ('https://example.invalid/x.jpg', 'data:image/svg+xml;base64,AAAA', 'data:image/jpeg;base64,' + 'A' * 20000, 123):
        res = env.put('/api/objects/c-th2', headers=k2, json={'kind': 'contact', 'data': {**base, 'thumb': bad, 'note': str(bad)[:20]}})
        assert res.status_code == 200 and 'thumb' not in res.json()['data']



def test_mobile_targets_get_tn(env):
    k2 = auth_header(env, 'k2')
    pt = {'type': 'Point', 'coordinates': [125.9, 37.4]}
    a = env.put('/api/objects/c-1', headers=k2, json={'kind': 'contact', 'data': {'geom': pt, 'symbol': 'inf', 'tn': 'A0001'}}).json()
    b = env.put('/api/objects/m-1', headers=k2, json={'kind': 'marker', 'data': {'geom': pt, 'icon': 'rp'}}).json()
    n = lambda tn: int(tn[1:])
    assert a['data']['tn'].startswith('M') and n(b['data']['tn']) == n(a['data']['tn']) + 1  # 단말이 보낸 tn 은 무시하고 서버가 매긴다
    # 고쳐도 TN 은 그대로, 지워도 번호를 다시 쓰지 않는다
    env.put('/api/objects/c-1', headers=k2, json={'kind': 'contact', 'data': {'geom': pt, 'symbol': 'tank', 'tn': 'X'}})
    assert env.store.get_object('c-1')['data']['tn'] == a['data']['tn']
    env.delete('/api/objects/m-1', headers=k2)
    c = env.put('/api/objects/c-2', headers=k2, json={'kind': 'contact', 'data': {'geom': pt}}).json()
    assert n(c['data']['tn']) == n(a['data']['tn']) + 2
    # 선·구역·요청에는 TN 을 매기지 않는다
    line = env.put('/api/objects/l-1', headers=k2, json={'kind': 'line', 'data': {
        'geom': {'type': 'LineString', 'coordinates': [[125.9, 37.4], [126.0, 37.5]]}}}).json()
    assert 'tn' not in line['data']


def test_existing_mobile_targets_are_backfilled(tmp_path):
    db = tmp_path / 'old.db'
    store = Store(db)
    store.add_unit('FLAG', '기함', 'vessel')
    store.add_user('u', 'U', 'FLAG', hash_password(PASSWORD))
    user = store.get_user_by_username('u')
    for i in range(2):
        store.put_object(user, f'old-{i}', 'contact', {'geom': {'type': 'Point', 'coordinates': [125.9, 37.4]}})
    with store._conn() as c:  # TN 이 없던 시절의 데이터
        c.execute("UPDATE objects SET data=json_remove(data, '$.tn')")
        c.execute('DELETE FROM counters')
    reopened = Store(db)
    got = [int(reopened.get_object(f'old-{i}')['data']['tn'][1:]) for i in range(2)]
    assert got[1] == got[0] + 1
    new_tn = reopened.put_object(user, 'new', 'marker', {'geom': {'type': 'Point', 'coordinates': [125.9, 37.4]}})[0]['data']['tn']
    assert int(new_tn[1:]) > got[1]


def test_users_have_tn_and_position_carries_it(env):
    users = {u['username']: u for u in env.store.list_users()}
    tns = [users[n]['tn'] for n in ('k2', 'k2m', 'k3', 'flag')]
    assert all(t and t.startswith('M') for t in tns) and len(set(tns)) == 4
    # 로그인 정보에 내 TN 이 실린다
    assert login(env).json()['user']['tn'] == users['k2']['tn']
    # 새 사용자도 받고, 지도 표적 번호와 겹치지 않는다
    pt = {'type': 'Point', 'coordinates': [125.9, 37.4]}
    c = env.put('/api/objects/c-9', headers=auth_header(env), json={'kind': 'contact', 'data': {'geom': pt}}).json()
    assert c['data']['tn'] not in tns
    # 팀원 위치(ATHENA 로 보내는 것)에 TN 이 들어간다
    env.post('/api/me/pos', headers=auth_header(env), json={'lat': 37.4, 'lon': 125.9})
    pos = env.app.state.positions.items[users['k2']['id']]
    from gateway.multicast import position_target
    assert pos['tn'] == users['k2']['tn'] and position_target(pos)['tn'] == users['k2']['tn']


def test_existing_users_are_backfilled_with_tn(tmp_path):
    db = tmp_path / 'old.db'
    store = Store(db)
    store.add_unit('FLAG', '기함', 'vessel')
    store.add_user('a', 'A', 'FLAG', hash_password(PASSWORD))
    with store._conn() as c:
        c.execute('UPDATE users SET tn=NULL')
    assert Store(db).get_user_by_username('a')['tn'].startswith('M')


def test_my_trail_is_stored_in_db(env, monkeypatch):
    """내 위치 보고가 이동궤적으로 DB 에 쌓이고, 앱을 다시 열어도 받아 갈 수 있다."""
    monkeypatch.setattr('gateway.app.POSITION_MIN_INTERVAL_S', 0)
    h, other = auth_header(env), auth_header(env, 'k3')
    env.post('/api/me/pos', headers=h, json={'lat': 37.4000, 'lon': 125.9})
    env.post('/api/me/pos', headers=h, json={'lat': 37.4000 + 0.00005, 'lon': 125.9})  # 약 5m — 너무 가까워 건너뜀
    env.post('/api/me/pos', headers=h, json={'lat': 37.4010, 'lon': 125.9, 'accuracy': 500})  # 오차가 커서 건너뜀
    env.post('/api/me/pos', headers=h, json={'lat': 37.4010, 'lon': 125.9, 'accuracy': 10})
    env.post('/api/me/pos', headers=other, json={'lat': 36.0, 'lon': 126.0})

    pts = env.get('/api/me/trail', headers=h).json()
    assert [(p['lat'], p['lon']) for p in pts] == [(37.4, 125.9), (37.401, 125.9)]
    assert pts[0]['t'] <= pts[1]['t'] and pts[0]['t'] > 1e12  # 단말과 같은 ms 단위

    assert env.delete('/api/me/trail', headers=h).json() == {'success': True}
    assert env.get('/api/me/trail', headers=h).json() == []
    assert len(env.get('/api/me/trail', headers=other).json()) == 1


def test_my_trail_range_query(env):
    """경로추적 달력: since~until(ms) 기간의 내 궤적만 돌려준다."""
    h = auth_header(env)
    uid = env.get('/api/me', headers=h).json()['user']['id']
    day = 86400
    now = time.time()
    for i, ts in enumerate([now - 3 * day, now - 2 * day, now - 1 * day]):
        env.store.add_trail_point(uid, 37.0 + i * 0.01, 126.0, ts)

    pts = env.get('/api/me/trail', headers=h,
                  params={'since': int((now - 2.5 * day) * 1000), 'until': int((now - 0.5 * day) * 1000)}).json()
    assert [p['lat'] for p in pts] == [37.01, 37.02]
    # until 만 주면 보관 기간 처음부터
    assert len(env.get('/api/me/trail', headers=h, params={'until': int((now - 2.5 * day) * 1000)}).json()) == 1


def test_trail_keeps_alt_sog_cog(env, monkeypatch):
    """궤적 점마다 고도(alt)·대지속력(sog, m/s)·대지침로(cog)를 남기고, 관리자는 대원 경로를 조회한다."""
    monkeypatch.setattr('gateway.app.POSITION_MIN_INTERVAL_S', 0)
    h = auth_header(env)
    uid = env.get('/api/me', headers=h).json()['user']['id']
    env.post('/api/me/pos', headers=h, json={'lat': 37.40, 'lon': 125.9, 'alt': 12.34, 'speed': 5.55, 'heading': 359.6})
    env.post('/api/me/pos', headers=h, json={'lat': 37.41, 'lon': 125.9})  # 값이 없으면 None

    pts = env.get('/api/me/trail', headers=h).json()
    assert [(p['alt'], p['sog'], p['cog']) for p in pts] == [(12.3, 5.55, 0), (None, None, None)]

    assert env.get(f'/api/admin/users/{uid}/trail', headers=h).status_code == 403  # 관리자만
    env.store.add_unit('HQ', '본부', 'command')
    env.store.add_user('boss3', '관리자', 'HQ', hash_password(PASSWORD), None, 'admin')
    admin = auth_header(env, 'boss3')
    assert env.get(f'/api/admin/users/{uid}/trail', headers=admin).json() == pts


def test_trail_prune_drops_old_points(tmp_path):
    store = Store(tmp_path / 't.db')
    store.add_trail_point('u1', 37.0, 126.0, 1000.0)
    store.add_trail_point('u1', 37.1, 126.0, 5000.0)
    assert store.prune_trail(before=2000.0) == 1
    assert [p['t'] for p in store.list_trail('u1', since=0)] == [5000.0]


def test_weather_comes_from_open_meteo_not_athena(env, monkeypatch):
    """기상은 ATHENA 가 아니라 게이트웨이가 직접 받는다. 위치 보고가 없으면 작전구역 중심 기준."""
    asked = []

    async def fake_get(self, http, lat, lon):
        asked.append((lat, lon))
        return {'live': True, 'observed': '2026-11-16T12:15:00+00:00', 'hs': 0.5}
    monkeypatch.setattr('gateway.weather.Weather.get', fake_get)
    h = auth_header(env)

    body = env.get('/api/weather', headers=h).json()
    assert body['source'] == 'Open-Meteo' and body['points'][0]['name'] == '작전구역 중심'
    assert body['points'][0]['env']['hs'] == 0.5 and asked[-1] == (37.402, 125.977)

    env.post('/api/me/pos', headers=h, json={'lat': 37.5, 'lon': 126.1})
    assert env.get('/api/weather', headers=h).json()['points'][0]['name'] == '내 위치'
    assert asked[-1] == (37.5, 126.1)


def test_relay_uses_token_actor_and_never_overwrites(env):
    """중계: 작성자는 요청 본문 author_id 가 아니라 인증된 토큰 주체로 강제되고, 서버에 이미 있으면 그대로 둔다."""
    k2, k2m = auth_header(env), auth_header(env, 'k2m')
    k2_id = env.store.get_user_by_username('k2')['id']
    k2m_id = env.store.get_user_by_username('k2m')['id']
    body = {'kind': 'marker', 'author_id': k2_id, 'data': {'label': '관측소', 'geom': {'type': 'Point', 'coordinates': [126.0, 37.4]}}}
    res = env.put('/api/objects/m-relay/relay', headers=k2m, json=body)
    assert res.status_code == 200
    assert res.json()['author_id'] == k2m_id and res.json()['author_id'] != k2_id
    assert res.json()['data']['label'] == '관측소' and res.json()['unit_id'] == 'K2'
    # 이미 있는 객체는 중계본이 덮지 않는다 (먼저 올린 원작성자 판 그대로)
    env.put('/api/objects/m-direct', headers=k2, json={'kind': 'marker', 'data': {'label': '원판', 'geom': {'type': 'Point', 'coordinates': [126.0, 37.4]}}})
    again = env.put('/api/objects/m-direct/relay', headers=k2m,
                    json={'kind': 'marker', 'author_id': k2_id, 'data': {'label': '늦은 중계', 'geom': {'type': 'Point', 'coordinates': [126.0, 37.4]}}})
    assert again.status_code == 200 and again.json()['data']['label'] == '원판' and again.json()['author_id'] == k2_id
    # 교신 등 표적이 아닌 종류는 중계할 수 없다
    assert env.put('/api/objects/x-relay/relay', headers=k2m, json={'kind': 'msg', 'author_id': k2_id, 'data': {'text': 'a'}}).status_code == 400
    # 모르는 작성자를 적어 보내도 올린 사람이 작성자가 된다
    res = env.put('/api/objects/m-relay2/relay', headers=k2m, json={**body, 'author_id': 'nobody'})
    assert res.json()['author_id'] == k2m_id


def test_file_url_must_point_to_our_files(env):
    """첨부 주소는 우리 서버 파일만 허용 — 외부 주소면 단말이 토큰을 붙여 요청해 토큰이 샌다."""
    k2 = auth_header(env)
    geom = {'type': 'Point', 'coordinates': [126.0, 37.4]}
    evil = {'id': 'abc', 'url': 'https://evil.example/x', 'mime': 'image/jpeg'}
    res = env.put('/api/objects/m-evil', headers=k2, json={'kind': 'marker', 'data': {'geom': geom, 'file': evil}})
    assert res.status_code == 200 and 'file' not in res.json()['data']
    ok = {'id': 'abc123', 'url': '/api/files/abc123', 'mime': 'image/jpeg'}
    res = env.put('/api/objects/m-ok', headers=k2, json={'kind': 'marker', 'data': {'geom': geom, 'file': ok}})
    assert res.json()['data']['file']['url'] == '/api/files/abc123'


def test_relay_does_not_overwrite_inside_transaction(env):
    """확인과 생성 사이에 원작성자 판이 먼저 들어와도 중계본이 덮지 않는다."""
    store = env.store
    k2 = store.get_user_by_username('k2')
    k2m = store.get_user_by_username('k2m')
    geom = {'type': 'Point', 'coordinates': [126.0, 37.4]}
    real_get = store.get_object
    calls = {'n': 0}

    def racing_get(obj_id):  # relay 의 사전 확인 직후 원작성자가 새 판을 올린 상황
        calls['n'] += 1
        if calls['n'] == 1:
            store.put_object(k2, obj_id, 'marker', {'geom': geom, 'label': '최신'})
            return None
        return real_get(obj_id)

    store.get_object = racing_get
    try:
        obj, _ = store.relay_object(k2m, 'm-race', 'marker', {'geom': geom, 'label': '옛판'}, 'all')
    finally:
        store.get_object = real_get
    assert real_get('m-race')['data']['label'] == '최신'


def test_relay_records_who_relayed_and_it_cannot_be_forged(env):
    """중계본엔 실제로 올린 사람(토큰의 사용자)이 작성자·relay 로 강제로 남고, 클라이언트가 이 값을 넣거나 지울 수 없다."""
    k2, k2m = auth_header(env), auth_header(env, 'k2m')
    k2m_id = env.store.get_user_by_username('k2m')['id']
    geom = {'type': 'Point', 'coordinates': [126.0, 37.4]}
    fake = {'user_id': 'someone', 'name': '가짜', 'at': 'x'}
    res = env.put('/api/objects/m-r1/relay', headers=k2m,
                  json={'kind': 'marker', 'author_id': 'someone-else', 'data': {'geom': geom, 'relay': fake}}).json()
    assert res['author_id'] == k2m_id
    assert res['data']['relay']['user_id'] == k2m_id and res['data']['relay']['name'] == '갈매기 1-1' and res['data']['relay']['at']
    # 작성자가 고쳐도(relay 를 빼거나 바꿔 보내도) 중계 기록은 남는다
    res = env.put('/api/objects/m-r1', headers=k2m, json={'kind': 'marker', 'data': {'geom': geom, 'label': '수정', 'relay': fake}}).json()
    assert res['data']['label'] == '수정' and res['data']['relay']['user_id'] == k2m_id
    # 일반 저장으로는 중계 기록을 꾸며 넣을 수 없다
    res = env.put('/api/objects/m-r2', headers=k2, json={'kind': 'marker', 'data': {'geom': geom, 'relay': fake}}).json()
    assert 'relay' not in res['data']


def test_relay_cannot_impersonate_another_user_or_other_unit(env):
    """아무 대원이나 author_id=<관리자·타 대대> 를 적어 보내도 그 명의·제대로 저장되지 않는다."""
    env.store.add_user('boss', '관리자', 'FLAG', hash_password(PASSWORD), '지휘관', 'admin')
    boss_id = env.store.get_user_by_username('boss')['id']
    k3, k2m = auth_header(env, 'k3'), auth_header(env, 'k2m')
    geom = {'type': 'Point', 'coordinates': [126.0, 37.4]}
    res = env.put('/api/objects/m-spoof/relay', headers=k3,
                  json={'kind': 'contact', 'author_id': boss_id, 'data': {'geom': geom, 'label': '사칭 접촉', 'symbol': 'inf'}})
    assert res.status_code == 200
    o = res.json()
    assert o['author_id'] != boss_id and o['author_id'] == env.store.get_user_by_username('k3')['id']
    assert o['unit_id'] == 'K3' and o['unit_id'] != 'FLAG'
    assert o['data']['relay']['user_id'] == o['author_id']
    # 남의 제대 전용(unit) 객체는 중계 응답으로 존재·내용을 볼 수 없다
    env.put('/api/objects/m-k2only', headers=k2m, json={'kind': 'marker', 'scope': 'unit', 'data': {'geom': geom, 'label': 'K2 전용'}})
    hid = env.put('/api/objects/m-k2only/relay', headers=k3, json={'kind': 'marker', 'scope': 'all', 'data': {'geom': geom, 'label': '덮어쓰기'}})
    assert hid.status_code == 403


def test_query_and_cookie_tokens_are_not_accepted(env):
    """H1: URL 쿼리(?token=)·쿠키 토큰은 받지 않는다 — Authorization: Bearer 헤더만."""
    token = login(env).json()['token']
    assert env.get(f'/api/me?token={token}').status_code == 401
    assert env.get('/api/me', headers={'Authorization': f'Bearer {token}'}).status_code == 200
    assert env.get('/api/me', headers={'Cookie': f'token={token}'}).status_code == 401
    assert env.get(f'/api/files/{"a" * 32}?token={token}').status_code == 401


def test_net_join_locks_after_repeated_wrong_passwords(env):
    """H5: 교신망 참가 비밀번호를 연속으로 틀리면 잠시 잠긴다 (429)."""
    flag, k2 = auth_header(env, 'flag'), auth_header(env, 'k2')
    net_id = env.post('/api/nets', headers=flag, json={'name': '작전망', 'password': 'correct-horse'}).json()['id']
    for _ in range(5):
        assert env.post(f'/api/nets/{net_id}/join', headers=k2, json={'password': 'wrong-guess'}).status_code == 403
    assert env.post(f'/api/nets/{net_id}/join', headers=k2, json={'password': 'correct-horse'}).status_code == 429
    # 다른 대원은 잠금에 영향받지 않는다
    assert env.post(f'/api/nets/{net_id}/join', headers=auth_header(env, 'k2m'), json={'password': 'correct-horse'}).status_code == 200


def test_glyphs_placeholder_is_empty_and_public(env):
    res = env.get('/glyphs/Plex KR Medium/0-255.pbf')
    assert res.status_code == 200 and res.content == b''


def test_admin_dashboard_gets_every_target_but_terminals_only_their_area(env):
    # 관리자 대시보드(all=true)는 작전구역 밖 표적(E-900)까지, 지휘자는 all 을 보내도 작전구역 안만
    env.store.add_user('boss2', '관리자', 'K2', hash_password(PASSWORD), '지휘관', 'admin')
    for who, want in (('boss2', ['E-900', 'T-031']), ('k2', ['T-031'])):
        token = login(env, username=who).json()['token']
        with env.websocket_connect('/ws') as ws:
            ws.send_json({'op': 'auth', 'token': token, 'profile': 'sat', 'all': True})
            assert ws.receive_json()['op'] == 'hello'
            snap = ws.receive_json()
            assert sorted(t['id'] for t in snap['targets']) == want, who
        ids = sorted(t['id'] for t in env.get('/api/targets?all=1', headers=auth_header(env, who)).json())
        assert ids == want, who


def test_task_accepts_new_mission_types(env):
    """방어·추적·차단·나포검문 임무를 표적에 걸어 하달할 수 있다."""
    k2 = auth_header(env, 'k2')
    for i, mtype in enumerate(('defend', 'track', 'block', 'board')):
        res = env.put(f'/api/objects/t-new-{i}', headers=k2, json={'kind': 'task', 'data': {
            'title': f'T-031 {mtype}', 'mtype': mtype, 'assignee_unit': 'K2', 'target_id': 'T-031'}})
        assert res.status_code == 200, res.text
        assert res.json()['data']['mtype'] == mtype


def test_assigned_task_reaches_assignee_unit(env):
    """임무를 받으면 받은 제대의 임무 목록에 들어온다 — 하달한 쪽이 다른 계통(관리자 본부)이어도."""
    env.store.add_unit('HQ', '본부', 'vessel')
    env.store.add_user('hq', '본부 관리자', 'HQ', hash_password(PASSWORD), '본부', 'admin')
    hq, k3, k2 = auth_header(env, 'hq'), auth_header(env, 'k3'), auth_header(env, 'k2')
    res = env.put('/api/objects/t-hq', headers=hq, json={'kind': 'task', 'scope': 'unit', 'data': {
        'title': 'T-031 차단', 'mtype': 'block', 'assignee_unit': 'K3', 'target_id': 'T-031'}})
    assert res.status_code == 200, res.text
    ids = lambda who: {o['id'] for o in env.get('/api/objects', headers=who).json()['items']}
    assert 't-hq' in ids(k3)       # 받은 제대
    assert 't-hq' not in ids(k2)   # 상관없는 형제 제대는 계통 한정 임무를 보지 않는다


def test_contact_motion_is_validated(env):
    """이동·공격 중인 접촉 보고의 이동 방향(0~359°)과 속도(km/h·kn)를 저장한다. 이상한 값은 버린다."""
    k2 = auth_header(env, 'k2')
    geom = {'type': 'Point', 'coordinates': [126.0, 37.44]}
    put = lambda oid, **d: env.put(f'/api/objects/{oid}', headers=k2,
                                   json={'kind': 'contact', 'data': {'geom': geom, 'activity': '이동', **d}})
    ok = put('c-mv', heading=405, speed=12.34, speed_unit='kmh').json()['data']
    assert (ok['heading'], ok['speed'], ok['speed_unit']) == (45, 12.3, 'kmh')
    bad = put('c-bad', heading='북', speed=-3, speed_unit='mph').json()['data']
    assert 'heading' not in bad and 'speed' not in bad and 'speed_unit' not in bad


def test_contact_track_keeps_valid_history(env):
    """재관측으로 옮긴 접촉 보고는 이전 위치들(track)을 남긴다. 좌표가 이상한 점은 버리고 최근 50개만 둔다."""
    k2 = auth_header(env, 'k2')
    track = [{'lon': 126.0 + i * 0.001, 'lat': 37.4, 'at': f'2026-11-18T0{i % 10}:00:00Z'} for i in range(60)]
    track += [{'lon': 500, 'lat': 37.4, 'at': 'x'}, {'lat': 37.4}, 'junk']
    data = env.put('/api/objects/c-trk', headers=k2, json={'kind': 'contact', 'data': {
        'geom': {'type': 'Point', 'coordinates': [126.1, 37.45]}, 'track': track}}).json()['data']
    assert len(data['track']) == 50
    assert data['track'][-1] == {'lon': 126.059, 'lat': 37.4, 'at': '2026-11-18T09:00:00Z'}
    bad = env.put('/api/objects/c-trk2', headers=k2, json={'kind': 'contact', 'data': {
        'geom': {'type': 'Point', 'coordinates': [126.1, 37.45]}, 'track': 'nope'}}).json()['data']
    assert 'track' not in bad


def test_uav_launch_list_stop(env):
    headers = auth_header(env)
    route = [[125.98, 37.44], [126.0, 37.44]]
    assert env.post('/api/uav', json={'route': route[:1]}, headers=headers).status_code == 400
    sortie = env.post('/api/uav', json={'route': route}, headers=headers).json()
    assert sortie['state'] == 'flying' and sortie['route'] == route
    assert [s['id'] for s in env.get('/api/uav', headers=headers).json()] == [sortie['id']]
    # 다른 계통 지휘자는 중지할 수 없다
    assert env.delete(f'/api/uav/{sortie["id"]}', headers=auth_header(env, 'k3')).status_code == 403
    assert env.delete(f'/api/uav/{sortie["id"]}', headers=headers).json()['success']
    assert env.get('/api/uav', headers=headers).json()[0]['state'] == 'done'
    assert env.delete('/api/uav/nope', headers=headers).status_code == 404


def test_uav_state_is_pushed_over_ws(env):
    token = login(env).json()['token']
    env.post('/api/uav', json={'route': [[125.98, 37.44], [126.0, 37.44]]}, headers={'Authorization': f'Bearer {token}'})
    with env.websocket_connect('/ws') as ws:
        ws.send_json({'op': 'auth', 'token': token})
        for _ in range(10):
            msg = ws.receive_json()
            if msg['op'] == 'uav':
                assert msg['list'][0]['callsign'].startswith('UAV-')
                break
        else:
            pytest.fail('uav 상태를 받지 못했다')
