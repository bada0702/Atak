"""관리자 대시보드 전용 API: 관리자만 쓰고, 전체 표적·작전명령·구조 지정·장비를 다룬다."""
import pytest

from gateway.auth import hash_password
from test_app import PASSWORD, auth_header, env  # noqa: F401  (env 는 fixture)

GEOM = {'type': 'Point', 'coordinates': [126.0, 37.4]}


@pytest.fixture
def admin(env):  # noqa: F811
    env.store.add_user('boss', '관리자', 'K2', hash_password(PASSWORD), '지휘관', 'admin')
    return auth_header(env, 'boss')


def test_admin_only(env, admin):  # noqa: F811
    leader = auth_header(env, 'k2')
    for method, path in (('get', '/api/admin/targets'), ('get', '/api/admin/equipment'),
                         ('post', '/api/admin/orders'), ('post', '/api/admin/sos/x/rescue'),
                         ('post', '/api/admin/equipment')):
        kw = {'json': {}} if method == 'post' else {}
        assert getattr(env, method)(path, headers=leader, **kw).status_code == 403, path
    assert env.get('/api/admin/targets').status_code == 401


def test_admin_sees_every_athena_target_regardless_of_area(env, admin):  # noqa: F811
    # 관리자 소속(K2)의 작전구역 밖 표적(E-900)까지 다 받는다
    ids = {t['id'] for t in env.get('/api/admin/targets', headers=admin).json()}
    assert ids == {'T-031', 'E-900'}


def test_order_arrives_approved_at_the_unit(env, admin):  # noqa: F811
    res = env.post('/api/admin/orders', headers=admin, json={
        'title': '북측 해안 수색', 'assignee_unit': 'K2', 'mtype': 'recon', 'priority': 'urgent', 'purpose': '침투 확인', 'geom': GEOM})
    assert res.status_code == 200, res.text
    task = res.json()
    assert task['kind'] == 'task' and task['data']['status'] == 'approved'
    assert task['data']['assignee_unit'] == 'K2' and task['data']['log'][-1]['note'] == '작전명령 하달'
    # 받은 제대가 바로 접수할 수 있다
    k2m = auth_header(env, 'k2m')
    assert env.post(f"/api/objects/{task['id']}/status", headers=k2m, json={'status': 'accepted'}).status_code == 200
    # 제목·제대·종류 검사
    assert env.post('/api/admin/orders', headers=admin, json={'title': ' ', 'assignee_unit': 'K2'}).status_code == 400
    assert env.post('/api/admin/orders', headers=admin, json={'title': 'x', 'assignee_unit': 'NOPE'}).status_code == 400
    assert env.post('/api/admin/orders', headers=admin, json={'title': 'x', 'assignee_unit': 'K2', 'priority': 'now'}).status_code == 400


def test_rescue_sends_task_and_marks_sos(env, admin):  # noqa: F811
    k2m = auth_header(env, 'k2m')
    env.put('/api/objects/s-1', headers=k2m, json={'kind': 'sos', 'data': {'geom': GEOM, 'note': '부상자'}})
    res = env.post('/api/admin/sos/s-1/rescue', headers=admin, json={'unit_id': 'K3', 'note': '헬기 대기'})
    assert res.status_code == 200, res.text
    task, sos = res.json()['task'], res.json()['sos']
    assert task['data']['assignee_unit'] == 'K3' and task['data']['geom'] == GEOM and task['data']['status'] == 'approved'
    assert task['data']['rescue_for'] == 's-1' and task['data']['priority'] == 'urgent'
    assert sos['data']['status'] == 'ack' and sos['data']['rescue']['task_id'] == task['id']
    assert sos['data']['rescue']['unit_id'] == 'K3' and '구조' in sos['data']['log'][-1]['note']
    # SOS 가 아니거나 없으면 거부
    env.put('/api/objects/m-1', headers=k2m, json={'kind': 'marker', 'data': {'geom': GEOM}})
    assert env.post('/api/admin/sos/m-1/rescue', headers=admin, json={'unit_id': 'K3'}).status_code == 400
    assert env.post('/api/admin/sos/none/rescue', headers=admin, json={'unit_id': 'K3'}).status_code == 400
    assert env.post('/api/admin/sos/s-1/rescue', headers=admin, json={'unit_id': 'NOPE'}).status_code == 400


def test_equipment_crud(env, admin):  # noqa: F811
    res = env.post('/api/admin/equipment', headers=admin, json={
        'unit_id': 'K2', 'name': '휴대용 무전기', 'category': '통신', 'serial': 'R-001', 'qty': 4, 'status': 'ok'})
    assert res.status_code == 200, res.text
    eq = res.json()
    assert eq['name'] == '휴대용 무전기' and eq['qty'] == 4 and eq['updated_by'] == '지휘관'
    res = env.patch(f"/api/admin/equipment/{eq['id']}", headers=admin, json={'status': 'down', 'note': '안테나 파손'})
    assert res.status_code == 200, res.text
    assert res.json()['status'] == 'down' and res.json()['note'] == '안테나 파손' and res.json()['name'] == '휴대용 무전기'
    assert [e['id'] for e in env.get('/api/admin/equipment', headers=admin).json()] == [eq['id']]
    # 잘못된 값
    bad = {'unit_id': 'K2', 'name': 'x', 'qty': 1, 'status': 'broken'}
    assert env.post('/api/admin/equipment', headers=admin, json=bad).status_code == 400
    assert env.post('/api/admin/equipment', headers=admin, json={**bad, 'status': 'ok', 'unit_id': 'NOPE'}).status_code == 400
    assert env.post('/api/admin/equipment', headers=admin, json={**bad, 'status': 'ok', 'qty': -1}).status_code == 422
    assert env.post('/api/admin/equipment', headers=admin, json={**bad, 'status': 'ok', 'name': ' '}).status_code == 400
    assert env.delete(f"/api/admin/equipment/{eq['id']}", headers=admin).status_code == 200
    assert env.get('/api/admin/equipment', headers=admin).json() == []
    assert env.delete(f"/api/admin/equipment/{eq['id']}", headers=admin).status_code == 404


def test_members_show_token_dates_to_admin_only(env, admin):  # noqa: F811
    """인원 관리: 마지막 토큰 발급(로그인)·만료 예정·폐기 시각을 관리자에게만 보여 준다."""
    auth_header(env, 'k2m')  # 로그인 → 토큰 발급 시각 기록
    row = lambda who: next(m for m in env.get('/api/team/members', headers=who).json() if m['username'] == 'k2m')
    m = row(admin)
    assert m['token_issued_at'] and m['token_expires_at'] > m['token_issued_at'] and m['tokens_revoked_at'] is None
    assert env.post(f"/api/team/members/{m['id']}/revoke", headers=admin).status_code == 200
    assert row(admin)['tokens_revoked_at']
    # 비밀번호 초기화도 기존 토큰을 무효로 하므로 폐기 시각이 남는다
    before = row(admin)['tokens_revoked_at']
    assert env.patch(f"/api/team/members/{m['id']}", headers=admin, json={'password': 'newpass1234'}).status_code == 200
    assert row(admin)['tokens_revoked_at'] >= before
    assert env.post('/api/auth/login', json={'username': 'k2m', 'password': 'newpass1234'}).status_code == 200
    # 지휘자에게는 보이지 않는다
    assert 'token_issued_at' not in row(auth_header(env, 'k2'))


def test_urgent_alert_to_unit_and_ack(env, admin):  # noqa: F811
    """긴급 알림: 관리자만 보낸다. 대상 제대(와 그 아래)를 data.units 로 정해 단말이 자기 것만 띄우고, 확인(ack)이 쌓인다."""
    res = env.post('/api/admin/alerts', headers=admin, json={'text': '즉시 철수', 'level': 'urgent', 'unit_id': 'FLAG'})
    assert res.status_code == 200, res.text
    a = res.json()
    assert a['kind'] == 'alert' and a['data']['text'] == '즉시 철수' and a['data']['level'] == 'urgent'
    assert set(a['data']['units']) == {'FLAG', 'K2', 'K3'}
    every = env.post('/api/admin/alerts', headers=admin, json={'text': '전파 시험', 'level': 'info'}).json()
    assert 'units' not in every['data']  # 전체
    k2m = auth_header(env, 'k2m')
    assert env.post(f"/api/objects/{a['id']}/ack", headers=k2m).status_code == 200
    acks = env.get('/api/objects', headers=admin).json()['items']
    assert next(o for o in acks if o['id'] == a['id'])['data']['acks'][0]['callsign'] == '갈매기 1-1'
    # 관리자가 아니면 보낼 수 없다 (전용 경로도, 일반 저장 경로도)
    assert env.post('/api/admin/alerts', headers=k2m, json={'text': 'x'}).status_code == 403
    assert env.put('/api/objects/a-fake', headers=auth_header(env, 'k2'), json={'kind': 'alert', 'data': {'text': 'x'}}).status_code == 403
    # 내용·수준·제대 검사
    assert env.post('/api/admin/alerts', headers=admin, json={'text': ' '}).status_code == 400
    assert env.post('/api/admin/alerts', headers=admin, json={'text': 'x', 'level': 'loud'}).status_code == 400
    assert env.post('/api/admin/alerts', headers=admin, json={'text': 'x', 'unit_id': 'NOPE'}).status_code == 400


def test_token_ttl_setting(env, admin):  # noqa: F811
    """토큰 유효기간: 기본 12시간, 관리자 설정 허용 최대 72시간. 바꾼 뒤 발급한 토큰부터 적용되고, 만료 시각은 발급 때 값으로 남는다."""
    cur = env.get('/api/admin/settings/token', headers=admin).json()
    assert cur['ttl_hours'] == 12 and cur['max_hours'] == 72
    assert env.put('/api/admin/settings/token', headers=auth_header(env, 'k2'), json={'ttl_hours': 24}).status_code == 403
    assert env.put('/api/admin/settings/token', headers=admin, json={'ttl_hours': 0}).status_code == 422
    assert env.put('/api/admin/settings/token', headers=admin, json={'ttl_hours': 73}).status_code == 422
    assert env.put('/api/admin/settings/token', headers=admin, json={'ttl_hours': 721}).status_code == 422
    assert env.put('/api/admin/settings/token', headers=admin, json={'ttl_hours': 48}).json()['ttl_hours'] == 48
    res = env.post('/api/auth/login', json={'username': 'k2m', 'password': PASSWORD}).json()
    assert res['expires_in'] == 48 * 3600
    m = next(x for x in env.get('/api/team/members', headers=admin).json() if x['username'] == 'k2m')
    from datetime import datetime
    span = datetime.fromisoformat(m['token_expires_at']) - datetime.fromisoformat(m['token_issued_at'])
    assert span.total_seconds() == 48 * 3600
    # 설정을 바꿔도 이미 발급한 토큰의 만료 표시는 그대로
    env.put('/api/admin/settings/token', headers=admin, json={'ttl_hours': 1})
    m2 = next(x for x in env.get('/api/team/members', headers=admin).json() if x['username'] == 'k2m')
    assert m2['token_expires_at'] == m['token_expires_at']
    # 게이트웨이를 다시 띄워도 유지된다 (데이터 폴더에 저장)
    assert (env.app.state.settings_dir / 'token.json').exists()


def test_mobile_token_refresh(env, admin):  # noqa: F811
    """토큰 회전 갱신: 새 토큰을 받으면 이전 토큰은 즉시 무효, 다른 단말의 토큰은 유지된다. 폐기된 토큰은 못 한다."""
    env.put('/api/admin/settings/token', headers=admin, json={'ttl_hours': 48})
    old = env.post('/api/auth/login', json={'username': 'k2m', 'password': PASSWORD}).json()['token']
    other = env.post('/api/auth/login', json={'username': 'k2m', 'password': PASSWORD}).json()['token']
    res = env.post('/api/auth/refresh', headers={'Authorization': f'Bearer {old}'})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body['token'] != old and body['expires_in'] == 48 * 3600 and body['user']['username'] == 'k2m'
    assert env.get('/api/me', headers={'Authorization': f"Bearer {body['token']}"}).status_code == 200
    # 회전으로 이전 토큰은 폐기되고, 다시 갱신에도 쓸 수 없다
    assert env.get('/api/me', headers={'Authorization': f'Bearer {old}'}).status_code == 401
    assert env.post('/api/auth/refresh', headers={'Authorization': f'Bearer {old}'}).status_code == 401
    # 같은 사용자의 다른 토큰(다른 단말)은 영향받지 않는다
    assert env.get('/api/me', headers={'Authorization': f'Bearer {other}'}).status_code == 200
    # 두 번째 회전도 새 토큰 → 또 새 토큰
    again = env.post('/api/auth/refresh', headers={'Authorization': f"Bearer {body['token']}"})
    assert again.status_code == 200
    assert env.get('/api/me', headers={'Authorization': f"Bearer {body['token']}"}).status_code == 401
    m = next(x for x in env.get('/api/team/members', headers=admin).json() if x['username'] == 'k2m')
    assert m['token_expires_at']
    env.post(f"/api/team/members/{m['id']}/revoke", headers=admin)
    assert env.post('/api/auth/refresh', headers={'Authorization': f"Bearer {again.json()['token']}"}).status_code == 401
    assert env.post('/api/auth/refresh').status_code == 401


def test_logout_immediately_invalidates_tokens(env):
    """로그아웃하면 서버 token_version 이 올라가 그 사용자의 토큰이 즉시 무효가 된다."""
    k2m = auth_header(env, 'k2m')
    other = auth_header(env, 'k2m')
    assert env.get('/api/me', headers=k2m).status_code == 200
    res = env.post('/api/auth/logout', headers=k2m)
    assert res.status_code == 200 and res.json()['success'] is True
    assert env.get('/api/me', headers=k2m).status_code == 401
    assert env.get('/api/me', headers=other).status_code == 401
    assert env.post('/api/auth/logout', headers=k2m).status_code == 401
    assert env.post('/api/auth/logout').status_code == 401
    # 다시 로그인하면 새 버전의 토큰으로 정상 동작
    assert env.get('/api/me', headers=auth_header(env, 'k2m')).status_code == 200


def test_old_saved_ttl_is_ignored_and_defaults_to_12h(env, admin):  # noqa: F811
    """예전에 720시간(30일)으로 저장된 token.json 은 허용 범위를 벗어나므로 무시하고 기본 12시간을 쓴다."""
    from gateway.admin_api import load_token_ttl
    path = env.app.state.settings_dir / 'token.json'
    path.write_text('{"ttl_hours": 720}', encoding='utf-8')
    assert load_token_ttl(env.app.state.settings_dir, 12 * 3600) == 12 * 3600
    path.write_text('{"ttl_hours": 72}', encoding='utf-8')
    assert load_token_ttl(env.app.state.settings_dir, 12 * 3600) == 72 * 3600


def test_admin_creates_and_edits_any_target_with_opacity(env, admin):  # noqa: F811
    # 관리자가 만든 표적은 TN 을 받고, 투명도는 0.1~1 로 맞춰 저장한다 (1 이면 기본값이라 빼 둔다)
    res = env.put('/api/objects/cadm1', headers=admin, json={'kind': 'contact', 'scope': 'all', 'data': {
        'geom': GEOM, 'affiliation': 'enemy', 'symbol': 'inf', 'echelon': 'squad', 'opacity': 0.5}})
    assert res.status_code == 200, res.text
    o = res.json()
    assert o['data']['tn'] and o['data']['opacity'] == 0.5
    tn = o['data']['tn']
    # 다른 사람이 만든 표적도 관리자는 고칠 수 있고, TN 은 바뀌지 않는다
    k2m = auth_header(env, 'k2m')
    assert env.put('/api/objects/mk1', headers=k2m, json={'kind': 'marker', 'data': {'geom': GEOM, 'icon': 'rp'}}).status_code == 200
    res = env.put('/api/objects/mk1', headers=admin, json={'kind': 'marker', 'data': {'geom': GEOM, 'icon': 'op', 'opacity': 0.01}})
    assert res.status_code == 200, res.text
    assert res.json()['data']['opacity'] == 0.1 and res.json()['data']['icon'] == 'op'
    res = env.put('/api/objects/cadm1', headers=admin, json={'kind': 'contact', 'data': {'geom': GEOM, 'symbol': 'arm', 'opacity': 1}})
    assert 'opacity' not in res.json()['data'] and res.json()['data']['tn'] == tn
    bad = env.put('/api/objects/cadm1', headers=admin, json={'kind': 'contact', 'data': {'geom': GEOM, 'opacity': 'x'}})
    assert bad.status_code == 400


def test_athena_server_settings_apply_without_restart(env, admin):  # noqa: F811
    leader = auth_header(env, 'k2')
    assert env.get('/api/admin/settings/athena', headers=leader).status_code == 403
    assert env.put('/api/admin/settings/athena', headers=leader, json={}).status_code == 403
    cur = env.get('/api/admin/settings/athena', headers=admin).json()
    assert cur['config']['athena_url'] == 'http://127.0.0.1:1' and cur['saved'] == []
    # 잘못된 주소는 거부
    for bad in ({'athena_url': 'ftp://x'}, {'athena_url': 'http://'}, {'ai_timeout_s': 1}, {'ai_model': 'a b'},
                {'ollama_url': 'http://8.8.8.8:11434'}, {'ollama_url': 'https://api.example.com'},
                {'ollama_url': 'http://169.254.169.254'}, {'ollama_url': 'http://192.168.0.5@evil.example:80'}):
        assert env.put('/api/admin/settings/athena', headers=admin, json=bad).status_code == 400, bad
    # 로컬·사설 주소는 받는다
    for ok_url in ('http://127.0.0.1:11434', 'http://localhost:11434', 'http://192.168.0.5:11434', 'http://10.0.0.5:11434', ''):
        r = env.put('/api/admin/settings/athena', headers=admin, json={'ollama_url': ok_url})
        assert r.status_code == 200, (ok_url, r.text)
    env.delete('/api/admin/settings/athena', headers=admin)
    # 저장하면 바로 적용되고 (본체 WebSocket 주소도 바뀐다) 파일에 남는다
    res = env.put('/api/admin/settings/athena', headers=admin, json={'athena_url': 'https://10.0.0.5:5001/', 'athena_verify_tls': True})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body['config']['athena_url'] == 'https://10.0.0.5:5001' and body['ws_url'] == 'wss://10.0.0.5:5001/ws'
    assert set(body['saved']) == {'athena_url', 'athena_verify_tls'}
    assert env.app.state.upstream.ws_url == 'wss://10.0.0.5:5001/ws' and env.app.state.upstream.verify_tls is True
    assert (env.app.state.settings_dir / 'athena.json').exists()
    # 기본값으로 되돌리기
    body = env.delete('/api/admin/settings/athena', headers=admin).json()
    assert body['config']['athena_url'] == 'http://127.0.0.1:1' and body['saved'] == []
    assert env.app.state.upstream.ws_url == 'ws://127.0.0.1:1/ws'
    assert not (env.app.state.settings_dir / 'athena.json').exists()


def test_athena_connection_test_reports_failure(env, admin):  # noqa: F811
    res = env.post('/api/admin/settings/athena/test', headers=admin, json={'athena_url': 'http://127.0.0.1:1'})
    assert res.status_code == 200 and res.json()['ok'] is False
    assert env.post('/api/admin/settings/athena/test', headers=admin, json={'athena_url': 'nope'}).status_code == 400
    assert env.post('/api/admin/settings/athena/test', headers=admin,
                    json={'athena_url': 'http://127.0.0.1:1', 'ollama_url': 'http://8.8.8.8:11434'}).status_code == 400
