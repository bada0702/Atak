"""팀 공유(위치·객체·요청·비상·교신), 첨부 파일, 권한."""
import io

from gateway.auth import hash_password
from test_app import PASSWORD, auth_header, env, login  # noqa: F401  (pytest 픽스처 재사용)

POINT = {'type': 'Point', 'coordinates': [125.95, 37.42]}


def drain_until(ws, op):
    for _ in range(20):
        msg = ws.receive_json()
        if msg['op'] == op:
            return msg
    raise AssertionError(f'{op} 를 받지 못했다')


def test_gateway_never_writes_to_athena(env):
    """예전의 GPS 표적 등록·수동 표적·표적 삭제 경로는 없다 (ATHENA 로 쓰지 않는다)."""
    headers = auth_header(env)
    assert env.post('/api/me/gps', json={'lat': 37.4, 'lon': 125.9}, headers=headers).status_code in (404, 405)
    assert env.post('/api/targets/manual', json={}, headers=headers).status_code in (404, 405)
    assert env.delete('/api/targets/T-031', headers=headers).status_code in (404, 405)
    assert 'T-031' in env.book.view(None)


def test_position_is_shared_over_websocket_not_as_target(env):
    token = login(env).json()['token']
    with env.websocket_connect('/ws') as ws:
        ws.send_json({'op': 'auth', 'token': token, 'profile': 'lte'})
        assert ws.receive_json()['op'] == 'hello'
        ws.send_json({'op': 'sync', 'since': 0})
        ws.send_json({'op': 'pos', 'lat': 37.41, 'lon': 125.96, 'speed': 3.0, 'heading': 180, 'symbol': 'inf'})
        pos = drain_until(ws, 'pos')
        me = next(p for p in pos['list'] if p['username'] == 'k2')
        assert me['lat'] == 37.41 and me['symbol'] == 'inf' and me['callsign'] == '갈매기 1'
    assert not any(t.startswith('mob-') for t in env.book.view(None))


def test_object_put_is_idempotent_and_synced(env):
    headers = auth_header(env)
    body = {'kind': 'marker', 'data': {'geom': POINT, 'label': '집결지', 'icon': 'rp'}}
    a = env.put('/api/objects/m-1', json=body, headers=headers).json()
    b = env.put('/api/objects/m-1', json=body, headers=headers).json()
    assert a['seq'] == b['seq'] and a['rev'] == 1, '같은 내용 재전송은 바꾸지 않는다'
    res = env.get('/api/objects?since=0', headers=headers).json()
    assert [o['id'] for o in res['items']] == ['m-1']
    assert env.get(f"/api/objects?since={res['seq']}", headers=headers).json()['items'] == []

    token = login(env, username='k3').json()['token']
    with env.websocket_connect('/ws') as ws:
        ws.send_json({'op': 'auth', 'token': token})
        assert ws.receive_json()['op'] == 'hello'
        ws.send_json({'op': 'sync', 'since': 0})
        objs = drain_until(ws, 'objs')
        assert objs['items'][0]['data']['label'] == '집결지'
        env.delete('/api/objects/m-1', headers=headers)
        gone = drain_until(ws, 'objs')
        assert gone['items'] == [{'id': 'm-1', 'kind': 'marker', 'deleted': True, 'seq': gone['seq']}]


def test_object_validation(env):
    headers = auth_header(env)
    bad = [
        ('x', {'kind': 'marker', 'data': {'geom': {'type': 'Point', 'coordinates': [200, 0]}}}),
        ('x', {'kind': 'line', 'data': {'geom': POINT}}),
        ('x', {'kind': 'nope', 'data': {}}),
        ('a.b', {'kind': 'marker', 'data': {'geom': POINT}}),
        ('x', {'kind': 'msg', 'data': {'channel': 'team', 'text': ' '}}),
        ('x', {'kind': 'marker', 'scope': 'secret', 'data': {'geom': POINT}}),
    ]
    for oid, body in bad:
        assert env.put(f'/api/objects/{oid}', json=body, headers=headers).status_code in (400, 422), body


def test_only_author_or_commander_edits(env):
    member = auth_header(env, 'k2m')
    env.put('/api/objects/c-1', json={'kind': 'contact', 'data': {'geom': POINT, 'symbol': 'inf'}}, headers=member)
    sibling = auth_header(env, 'k3')
    assert env.delete('/api/objects/c-1', headers=sibling).status_code == 403, '형제 제대 지휘자는 못 지운다'
    assert env.put('/api/objects/c-1', json={'kind': 'contact', 'data': {'geom': POINT, 'symbol': 'arm'}},
                   headers=sibling).status_code == 403
    assert env.delete('/api/objects/c-1', headers=auth_header(env, 'flag')).status_code == 200, '상위 지휘자는 지운다'


def test_unit_scope_hides_from_sibling_units(env):
    env.put('/api/objects/u-1', json={'kind': 'marker', 'scope': 'unit', 'data': {'geom': POINT}},
            headers=auth_header(env))

    def seen(who):
        return [o['id'] for o in env.get('/api/objects', headers=auth_header(env, who)).json()['items']]
    assert seen('k2m') == ['u-1'] and seen('flag') == ['u-1']
    assert seen('k3') == []


def test_request_flow_and_sos_ack(env):
    member = auth_header(env, 'k2m')
    env.put('/api/objects/r-1', json={'kind': 'request', 'data': {'geom': POINT, 'type': 'medevac', 'status': 'done'}},
            headers=member)
    assert env.get('/api/objects', headers=member).json()['items'][0]['data']['status'] == 'sent', \
        '상태는 단말이 정하지 못한다'
    assert env.post('/api/objects/r-1/status', json={'status': 'approved'}, headers=member).status_code == 403
    assert env.post('/api/objects/r-1/status', json={'status': 'approved'},
                    headers=auth_header(env, 'k3')).status_code == 403
    ok = env.post('/api/objects/r-1/status', json={'status': 'approved', 'note': '헬기 출발'}, headers=auth_header(env))
    assert ok.json()['data']['status'] == 'approved' and ok.json()['data']['log'][-1]['note'] == '헬기 출발'
    # 작성자가 내용을 고쳐도 처리 상태는 그대로
    env.put('/api/objects/r-1', json={'kind': 'request', 'data': {'geom': POINT, 'type': 'medevac', 'note': '2명'}},
            headers=member)
    assert env.get('/api/objects', headers=member).json()['items'][0]['data']['status'] == 'approved'
    assert env.post('/api/objects/r-1/status', json={'status': 'cancelled'}, headers=member).status_code == 200

    env.put('/api/objects/s-1', json={'kind': 'sos', 'data': {'geom': POINT}}, headers=member)
    env.post('/api/objects/s-1/ack', headers=auth_header(env, 'k3'))
    acks = env.post('/api/objects/s-1/ack', headers=auth_header(env, 'k3')).json()['data']['acks']
    assert [a['callsign'] for a in acks] == ['갈매기 2']


def test_files_need_auth_and_real_content(env):
    headers = auth_header(env)
    jpeg = b'\xff\xd8\xff\xe0' + b'0' * 64
    up = env.post('/api/files', files={'file': ('a.jpg', io.BytesIO(jpeg), 'image/jpeg')}, headers=headers)
    assert up.status_code == 200
    url = up.json()['url']
    assert env.get(url).status_code == 401
    got = env.get(url, headers=headers)
    assert got.content == jpeg and got.headers['content-type'] == 'image/jpeg'
    assert 'sandbox' in got.headers['content-security-policy']
    assert env.post('/api/files', files={'file': ('x.html', io.BytesIO(b'<script>'), 'text/html')},
                    headers=headers).status_code == 415
    assert env.post('/api/files', files={'file': ('x.jpg', io.BytesIO(b'<html>'), 'image/jpeg')},
                    headers=headers).status_code == 415
    assert env.get('/uploads/anything').status_code == 404


def test_message_objects_are_immutable(env):
    headers = auth_header(env)
    body = {'kind': 'msg', 'data': {'channel': 'team', 'text': '이상 무'}}
    env.put('/api/objects/g-1', json=body, headers=headers)
    body['data']['text'] = '변경'
    assert env.put('/api/objects/g-1', json=body, headers=headers).status_code == 400


def test_team_management_permissions(env):
    member = auth_header(env, 'k2m')
    new = {'username': 'scout1', 'display_name': '정찰요원 1', 'callsign': '독수리', 'password': 'long-enough-pw'}
    assert env.post('/api/team/members', json=new, headers=member).status_code == 403, '대원은 팀원을 못 둔다'
    leader = auth_header(env)
    assert env.post('/api/team/members', json={**new, 'password': 'short'}, headers=leader).status_code == 400
    assert env.post('/api/team/members', json={**new, 'unit_id': 'K3'}, headers=leader).status_code == 403
    assert env.post('/api/team/members', json={**new, 'role': 'admin'}, headers=leader).status_code == 403
    added = env.post('/api/team/members', json=new, headers=leader).json()['member']
    assert added['unit_id'] == 'K2'
    k3 = next(m for m in env.get('/api/team/members', headers=leader).json() if m['username'] == 'k3')
    assert k3['manageable'] is False
    assert env.delete(f"/api/team/members/{k3['id']}", headers=leader).status_code == 403
    assert env.post(f"/api/team/members/{added['id']}/revoke", headers=leader).status_code == 200
    assert env.delete(f"/api/team/members/{added['id']}", headers=leader).status_code == 200

def test_file_access_requires_uploader_or_visible_reference(env):
    """H4: 첨부는 올린 사람·관리자, 또는 이 파일을 참조하는 보이는 객체의 열람자만 받는다."""
    k2, k3 = auth_header(env, 'k2'), auth_header(env, 'k3')
    jpeg = b'\xff\xd8\xff\xe0' + b'0' * 64
    up = env.post('/api/files', files={'file': ('a.jpg', io.BytesIO(jpeg), 'image/jpeg')}, headers=k2).json()
    fid, url = up['id'], up['url']
    assert env.get(url, headers=k2).status_code == 200   # 업로더 본인
    assert env.get(url, headers=k3).status_code == 403   # 다른 제대
    geom = {'type': 'Point', 'coordinates': [125.95, 37.42]}
    # K2 전용 객체에만 참조된 파일은 k3 가 못 본다
    env.put('/api/objects/m-k2file', headers=k2, json={'kind': 'marker', 'scope': 'unit', 'data': {'geom': geom, 'file': up}})
    assert env.get(url, headers=k3).status_code == 403
    # 전체 공개 객체가 참조하면 볼 수 있는 사람은 받는다
    env.put('/api/objects/m-allfile', headers=k2, json={'kind': 'marker', 'scope': 'all', 'data': {'geom': geom, 'file': up}})
    assert env.get(url, headers=k3).status_code == 200
    # 참조 객체가 지워지면 다시 막힌다
    env.delete('/api/objects/m-allfile', headers=k2)
    assert env.get(url, headers=k3).status_code == 403
    # 관리자는 받는다
    env.store.add_user('boss', '관리자', 'FLAG', hash_password(PASSWORD), '지휘관', 'admin')
    assert env.get(url, headers=auth_header(env, 'boss')).status_code == 200
    # 없는 파일은 404 (권한 검사 전에)
    assert env.get('/api/files/' + 'a' * 32, headers=k3).status_code == 404
