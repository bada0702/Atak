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
    store.add_user('k2', 'K-2 정장', 'K2', hash_password(PASSWORD), '갈매기 1', 'leader')
    settings = Settings(athena_url='http://127.0.0.1:1', data_dir=tmp_path, app_dist=tmp_path / 'none',
                        profiles={'lte': 0.02, 'sat': 0.05})
    app = create_app(settings, store=store, start_upstream=False)
    app.state.book.replace_all([AO_INSIDE, AO_OUTSIDE])
    with TestClient(app) as client:
        client.store, client.book = store, app.state.book
        yield client


def login(client, password=PASSWORD):
    return client.post('/api/auth/login', json={'username': 'k2', 'password': password})


def auth_header(client):
    return {'Authorization': f'Bearer {login(client).json()["token"]}'}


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
    env.store.add_unit('K3', '고속정 K-3', 'vessel', parent_id='FLAG')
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


def test_websocket_rejects_missing_or_bad_token(env):
    with env.websocket_connect('/ws') as ws:
        ws.send_json({'op': 'auth', 'token': 'junk'})
        with pytest.raises(WebSocketDisconnect) as e:
            ws.receive_json()
    assert e.value.code == 4401


def test_report_gps_creates_land_friendly_target(env):
    res = env.post('/api/me/gps', json={'lat': 37.42, 'lon': 125.95, 'speed': 2.5, 'heading': 90},
                   headers=auth_header(env))
    assert res.status_code == 200
    target = res.json()['target']
    assert target['type'] == 'land'
    assert target['status'] == 'friendly'
    assert target['id'] == 'mob-k2'
    assert target['latitude'] == 37.42
    assert target['longitude'] == 125.95
    # book 에 반영되었는지 확인
    view = env.book.view(None)
    assert 'mob-k2' in view
    assert view['mob-k2']['type'] == 'land'
    assert view['mob-k2']['status'] == 'friendly'


def test_websocket_gps_report_updates_target(env):
    token = login(env).json()['token']
    with env.websocket_connect('/ws') as ws:
        ws.send_json({'op': 'auth', 'token': token, 'profile': 'sat'})
        assert ws.receive_json()['op'] == 'hello'
        assert ws.receive_json()['op'] == 'snapshot'
        assert ws.receive_json()['op'] == 'status'

        # GPS 전송
        ws.send_json({'op': 'gps', 'lat': 37.41, 'lon': 125.96, 'speed': 3.0, 'heading': 180})
        delta = ws.receive_json()
        assert delta['op'] == 'delta'
        assert any(u['id'] == 'mob-k2' and u.get('type') == 'land' for u in delta['upd'])


def test_manual_target_creation_and_deletion(env):
    headers = auth_header(env)
    res = env.post('/api/targets/manual', json={
        'name': '적 경비정 382호', 'type': 'ship', 'status': 'enemy',
        'latitude': 37.43, 'longitude': 125.92, 'speed': 18, 'heading': 220,
    }, headers=headers)
    assert res.status_code == 200
    t = res.json()['target']
    assert t['status'] == 'enemy'
    assert t['id'].startswith('E-')
    # 표적 목록 확인
    assert t['id'] in env.book.view(None)

    # 표적 삭제
    del_res = env.delete(f"/api/targets/{t['id']}", headers=headers)
    assert del_res.status_code == 200
    assert t['id'] not in env.book.view(None)


def test_media_report_upload_and_listing(env):
    import io
    headers = auth_header(env)
    fake_img = io.BytesIO(b'FAKE_PHOTO_BYTES')
    files = {'file': ('field_photo.jpg', fake_img, 'image/jpeg')}
    data = {'lat': '37.425', 'lon': '125.98', 'note': 'NLL 인근 적 의심 선박 목격', 'media_type': 'photo'}
    
    upload_res = env.post('/api/media/upload', files=files, data=data, headers=headers)
    assert upload_res.status_code == 200
    rep = upload_res.json()['report']
    assert rep['media_type'] == 'photo'
    assert rep['lat'] == 37.425
    assert rep['url'].startswith('/uploads/')

    # 조회
    list_res = env.get('/api/media', headers=headers)
    assert list_res.status_code == 200
    reports = list_res.json()
    assert any(r['id'] == rep['id'] for r in reports)

    # 삭제
    del_res = env.delete(f"/api/media/{rep['id']}", headers=headers)
    assert del_res.status_code == 200


def test_team_members_management(env):
    headers = auth_header(env)
    # 목록 조회
    members = env.get('/api/team/members', headers=headers).json()
    assert len(members) >= 1

    # 새 팀원 추가
    add_res = env.post('/api/team/members', json={
        'username': 'scout1', 'display_name': '정찰요원 1', 'callsign': '독수리',
        'password': 'test-pass-scout', 'role': 'member'
    }, headers=headers)
    assert add_res.status_code == 200
    new_m = add_res.json()['member']
    assert new_m['username'] == 'scout1'

    # 팀원 삭제
    del_res = env.delete(f"/api/team/members/{new_m['id']}", headers=headers)
    assert del_res.status_code == 200


