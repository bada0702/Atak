import pytest

from gateway import auth
from gateway.store import Store, StoreError
from gateway.targets import TargetBook, apply, diff, in_ao, slim
from gateway.upstream import Upstream


# ── 인증 ──
def test_password_hash_roundtrip():
    stored = auth.hash_password('correct horse')
    assert auth.verify_password('correct horse', stored)
    assert not auth.verify_password('wrong', stored)
    assert not auth.verify_password('x', 'garbage')


def test_token_rejects_tampering_and_expiry():
    signer = auth.TokenSigner(b'k' * 32, ttl_s=60)
    token = signer.issue('u1', 3, now=1000)
    payload = signer.verify(token, now=1030)
    assert payload['sub'] == 'u1' and payload['ver'] == 3 and payload['exp'] == 1060
    assert isinstance(payload['jti'], str) and len(payload['jti']) >= 8  # 토큰마다 다른 식별자 (회전 폐기용)
    assert signer.issue('u1', 3, now=1000) != token
    assert signer.verify(token, now=1061) is None
    body, sig = token.split('.')
    assert signer.verify(body + '.' + sig[:-1] + ('A' if sig[-1] != 'A' else 'B'), now=1030) is None
    assert auth.TokenSigner(b'z' * 32, 60).verify(token, now=1030) is None
    assert signer.verify('not-a-token') is None


def test_login_throttle_locks_after_repeated_failures():
    t = auth.LoginThrottle(max_failures=3, lock_s=60)
    key = ('k2', '1.2.3.4')
    for _ in range(3):
        assert t.locked_for(key, now=0) == 0
        t.failed(key, now=0)
    assert t.locked_for(key, now=10) == 50
    assert t.locked_for(key, now=61) == 0
    t.succeeded(key)
    assert t.locked_for(key, now=10) == 0


# ── 제대 ──
def test_unit_inherits_area_of_operations_from_parent(tmp_path):
    s = Store(tmp_path / 'm.db')
    s.add_unit('FLAG', '기함', 'vessel', ao=(37.4, 125.97, 30))
    s.add_unit('K2', '고속정 K-2', 'vessel', parent_id='FLAG')
    s.add_unit('RIB', '검색팀', 'team', parent_id='K2', ao=(37.5, 126.0, 5))
    assert s.effective_ao('K2') == {'lat': 37.4, 'lon': 125.97, 'radius_nm': 30, 'from_unit': 'FLAG'}
    assert s.effective_ao('RIB')['from_unit'] == 'RIB'
    assert [u['id'] for u in s.unit_chain('RIB')] == ['RIB', 'K2', 'FLAG']


def test_store_rejects_bad_input(tmp_path):
    s = Store(tmp_path / 'm.db')
    with pytest.raises(StoreError):
        s.add_unit('X', 'x', 'army-group')
    with pytest.raises(StoreError):
        s.add_unit('X', 'x', 'vessel', ao=(95, 0, 1))
    with pytest.raises(StoreError):
        s.add_user('a', 'a', 'NOPE', 'h')


def test_revoke_bumps_token_version(tmp_path):
    s = Store(tmp_path / 'm.db')
    s.add_unit('K2', 'K-2', 'vessel')
    s.add_user('k2', 'K-2 정장', 'K2', 'h')
    assert s.revoke_tokens('k2')['token_version'] == 1
    assert s.set_active('k2', False)['token_version'] == 2


# ── 표적 ──
def test_slim_keeps_only_safe_fields_and_rounds():
    t = slim({'id': 7, 'latitude': '37.123456789', 'longitude': 125.5, 'speed': 22.04, 'heading': 329.6,
              'track_info': {'secret': 1}, 'weapons': '76mm', 'name': '', 'status': 'enemy'})
    assert t == {'id': '7', 'latitude': 37.12346, 'longitude': 125.5, 'speed': 22.0, 'heading': 330,
                 'status': 'enemy', 'weapons': '76mm'}
    assert 'track_info' not in t


@pytest.mark.parametrize('bad', [None, {}, {'id': 'a'}, {'id': 'a', 'latitude': 91, 'longitude': 0},
                                 {'id': 'a', 'latitude': 'x', 'longitude': 0}])
def test_slim_drops_unusable_targets(bad):
    assert slim(bad) is None


def test_diff_sends_new_targets_whole_and_existing_ones_as_changed_fields():
    prev = {'a': {'id': 'a', 'latitude': 1.0, 'longitude': 2.0, 'speed': 5.0, 'name': 'x'},
            'gone': {'id': 'gone', 'latitude': 0.0, 'longitude': 0.0}}
    cur = {'a': {'id': 'a', 'latitude': 1.00001, 'longitude': 2.0, 'speed': 5.0},
           'new': {'id': 'new', 'latitude': 3.0, 'longitude': 4.0}}
    updates, removed = diff(prev, cur)
    assert updates == [{'id': 'a', 'latitude': 1.00001, 'name': None},
                       {'id': 'new', 'latitude': 3.0, 'longitude': 4.0}]
    assert removed == ['gone']
    assert diff(cur, cur) == ([], [])


def test_timestamp_only_changes_are_held_back_until_30s():
    base = {'id': 'a', 'latitude': 1.0, 'longitude': 2.0, 'last_update': '2026-11-13T10:00:00'}
    assert diff({'a': base}, {'a': {**base, 'last_update': '2026-11-13T10:00:05'}}) == ([], [])
    assert diff({'a': base}, {'a': {**base, 'last_update': '2026-11-13T10:00:31'}})[0] == [
        {'id': 'a', 'last_update': '2026-11-13T10:00:31'}]
    moved = {**base, 'latitude': 1.1, 'last_update': '2026-11-13T10:00:05'}
    assert diff({'a': base}, {'a': moved})[0] == [{'id': 'a', 'latitude': 1.1, 'last_update': '2026-11-13T10:00:05'}]


def test_apply_tracks_what_the_device_holds():
    state = {'a': {'id': 'a', 'latitude': 1.0, 'name': 'x'}, 'b': {'id': 'b', 'latitude': 2.0}}
    nxt = apply(state, [{'id': 'a', 'latitude': 1.5, 'name': None}, {'id': 'c', 'latitude': 3.0}], ['b'])
    assert nxt == {'a': {'id': 'a', 'latitude': 1.5}, 'c': {'id': 'c', 'latitude': 3.0}}
    assert state['a']['name'] == 'x', '원본은 바꾸지 않는다'


def test_area_filter():
    ao = {'lat': 37.4, 'lon': 125.97, 'radius_nm': 30}
    assert in_ao({'latitude': 37.6, 'longitude': 126.1}, ao)
    assert not in_ao({'latitude': 38.6, 'longitude': 124.6}, ao)
    assert in_ao({'latitude': 0, 'longitude': 0}, None)


def test_upstream_applies_athena_messages():
    book = TargetBook()
    up = Upstream('ws://x/ws', False, book)
    up.handle({'action': 'targets_update', 'data': [{'id': 'a', 'latitude': 1, 'longitude': 1},
                                                   {'id': 'b', 'latitude': 2, 'longitude': 2}]})
    up.handle({'action': 'upsert', 'target': {'id': 'c', 'latitude': 3, 'longitude': 3}})
    up.handle({'action': 'delete', 'id': 'a'})
    up.handle({'action': 'alert_level', 'data': {'level': 'CAUTION'}})
    up.handle({'action': 'chat_message', 'text': 'ignored'})
    assert sorted(book.view(None)) == ['b', 'c']
    assert up.alert_level == 'CAUTION'
    v = book.version
    up.handle({'action': 'targets_update', 'data': [{'id': 'b', 'latitude': 2, 'longitude': 2},
                                                   {'id': 'c', 'latitude': 3, 'longitude': 3}]})
    assert book.version == v, '내용이 같으면 바뀐 것으로 보지 않는다'


def test_target_first_seen_is_kept_while_target_stays():
    """ATHENA 는 등록 시각을 주지 않으므로 게이트웨이가 처음 받은 시각을 '등록'으로 붙인다."""
    book = TargetBook()
    book.replace_all([{'id': 'a', 'latitude': 1, 'longitude': 1}])
    first = book.view(None)['a']['first_seen']
    assert first.endswith('+00:00')
    v = book.version
    book.replace_all([{'id': 'a', 'latitude': 1, 'longitude': 1}])
    assert book.version == v  # 같은 목록이면 변경 아님
    book.replace_all([{'id': 'a', 'latitude': 1.5, 'longitude': 1}, {'id': 'b', 'latitude': 2, 'longitude': 2}])
    assert book.view(None)['a']['first_seen'] == first  # 움직여도 등록 시각은 그대로
    assert 'first_seen' in book.view(None)['b']
    book.upsert({'id': 'a', 'latitude': 1.6, 'longitude': 1})
    assert book.view(None)['a']['first_seen'] == first
    book.peer_upsert({'id': 'p', 'latitude': 3, 'longitude': 3}, now=0)
    assert 'first_seen' in book.view(None)['p']
    book.delete('a')
    book.replace_all([{'id': 'b', 'latitude': 2, 'longitude': 2}])
    assert 'a' not in book._first_seen  # 사라진 표적의 기록은 쌓아 두지 않는다

# ── 설정 (H8) ──
def test_external_apis_are_off_by_default(monkeypatch):
    from gateway.config import load
    monkeypatch.delenv('MOBILE_ALLOW_EXTERNAL_APIS', raising=False)
    monkeypatch.setenv('MOBILE_DEM_DIR', '/tmp/dem')
    assert load().allow_external_apis is False
    monkeypatch.setenv('MOBILE_ALLOW_EXTERNAL_APIS', '1')
    assert load().allow_external_apis is True


def test_ai_url_must_be_local_or_private():
    from gateway import athena_config
    for ok in ('http://127.0.0.1:11434', 'http://localhost:11434', 'http://10.1.2.3:11434',
               'http://172.16.0.5:11434', 'http://192.168.1.20:11434', 'http://[::1]:11434', ''):
        assert athena_config.validate({'ollama_url': ok})['ollama_url'] == ok
    for bad in ('http://8.8.8.8:11434', 'https://cloud.example.com', 'http://169.254.169.254',
                'http://0.0.0.0:11434', 'http://100.64.0.1:11434', 'http://user:pw@127.0.0.1:11434'):
        with pytest.raises(athena_config.ConfigError):
            athena_config.validate({'ollama_url': bad})


def test_admin_seed_demo_rejects_short_password_and_random_password_works(tmp_path, monkeypatch):
    import io as _io
    from gateway import admin
    monkeypatch.setenv('MOBILE_DATA_DIR', str(tmp_path))
    monkeypatch.setenv('MOBILE_DEM_DIR', str(tmp_path))
    monkeypatch.setattr('sys.stdin', _io.StringIO('short\n'))
    assert admin.main(['seed-demo', '--password-stdin']) == 1
    monkeypatch.setattr('sys.stdin', _io.StringIO('long-enough-pw\n'))
    assert admin.main(['seed-demo', '--password-stdin']) == 0
    assert len(admin.random_password()) == 16 and admin.random_password() != admin.random_password()
