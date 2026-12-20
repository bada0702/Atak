import asyncio
import base64
import wave
from collections import deque
from io import BytesIO

import pytest
from fastapi.testclient import TestClient

from gateway.app import create_app
from gateway.auth import hash_password
from gateway.config import Settings
from gateway.ptt import PttManager, pcm16_wav
from gateway.store import Store

PASSWORD = 'test-password-1'
SKIP_MAX = 40


def b64(n: int, fill: bytes = b'\x01') -> str:
    return base64.b64encode(fill * n).decode()


def build_store(tmp_path) -> Store:
    store = Store(tmp_path / 'm.db')
    store.add_unit('FLAG', '기함', 'vessel', callsign='해송', ao=(37.402, 125.977, 30))
    store.add_unit('K2', '고속정 K-2', 'vessel', parent_id='FLAG', callsign='갈매기 1')
    store.add_unit('K3', '고속정 K-3', 'vessel', parent_id='FLAG', callsign='갈매기 2')
    store.add_user('k2', 'K-2 정장', 'K2', hash_password(PASSWORD), '갈매기 1', 'leader')
    store.add_user('k3', 'K-3 정장', 'K3', hash_password(PASSWORD), '갈매기 2', 'leader')
    store.add_user('flag', '기함 작전관', 'FLAG', hash_password(PASSWORD), '해송', 'leader')
    store.add_user('adm', '관리자', 'FLAG', hash_password(PASSWORD), '관리', 'admin')
    return store


@pytest.fixture
def env(tmp_path):
    store = build_store(tmp_path)
    settings = Settings(athena_url='http://127.0.0.1:1', data_dir=tmp_path, app_dist=tmp_path / 'none',
                        profiles={'lte': 0.02, 'sat': 0.05})
    app = create_app(settings, store=store, start_upstream=False)
    with TestClient(app) as client:
        client.store, client.app, client.data_dir = store, app, tmp_path
        yield client


def token(client, username):
    return client.post('/api/auth/login', json={'username': username, 'password': PASSWORD}).json()['token']


def open_ws(client, username):
    ws = client.websocket_connect('/ws')
    sock = ws.__enter__()
    sock.send_json({'op': 'auth', 'token': token(client, username), 'profile': 'lte'})
    sock._cm = ws
    assert sock.receive_json()['op'] == 'hello'
    return sock


@pytest.fixture
def conn(env):
    opened = []

    def _open(username):
        sock = open_ws(env, username)
        opened.append(sock)
        return sock
    yield _open
    for sock in opened:
        try:
            sock._cm.__exit__(None, None, None)
        except Exception:
            pass


def wait_op(ws, op, **match):
    """원하는 op(와 필드)가 나올 때까지 snapshot/status 등 다른 메시지를 건너뛴다."""
    for _ in range(SKIP_MAX):
        msg = ws.receive_json()
        if msg.get('op') == op and all(msg.get(k) == v for k, v in match.items()):
            return msg
    raise AssertionError(f'{op} 메시지를 받지 못했습니다')


def seen_until_sync(ws):
    """ptt_sync 를 보내고 ptt_floors 가 올 때까지 받은 op 목록 (그 사이 중계된 메시지 확인용)."""
    ws.send_json({'op': 'ptt_sync'})
    seen = []
    for _ in range(SKIP_MAX):
        msg = ws.receive_json()
        seen.append(msg)
        if msg.get('op') == 'ptt_floors':
            return seen
    raise AssertionError('ptt_floors 를 받지 못했습니다')


def user_of(store, username):
    return store.get_user_by_name(username) if hasattr(store, 'get_user_by_name') else \
        next(u for u in store.list_users() if u['username'] == username)


# ── 1. 화자 잠금 ──
def test_floor_acquire_busy_release(conn):
    a, b = conn('k2'), conn('k3')
    a.send_json({'op': 'ptt_start', 'net_id': 'all'})
    ok = wait_op(a, 'ptt_ok')
    assert ok['net_id'] == 'all' and ok['timeout_s'] == 60
    assert wait_op(a, 'ptt_state')['state'] == 'tx'
    assert wait_op(b, 'ptt_state')['state'] == 'tx'

    b.send_json({'op': 'ptt_start', 'net_id': 'all'})
    busy = wait_op(b, 'ptt_busy')
    assert busy['speaker']['callsign'] == '갈매기 1'
    assert busy['speaker']['unit_name'] == '고속정 K-2'
    assert busy['remaining_s'] > 0

    a.send_json({'op': 'ptt_stop', 'net_id': 'all'})
    for ws in (a, b):
        st = wait_op(ws, 'ptt_state', state='idle')
        assert st['reason'] == 'stop' and st['speaker'] is None

    b.send_json({'op': 'ptt_start', 'net_id': 'all'})
    wait_op(b, 'ptt_ok')


# ── 2. 타임아웃 (가짜 clock) ──
class FakeClock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def make_mgr(tmp_path, **kw):
    store = build_store(tmp_path)
    clock = FakeClock()
    mgr = PttManager(store, clock=clock, **kw)
    clients = {}
    for name in ('k2', 'k3', 'flag', 'adm'):
        user = user_of(store, name)
        sess = {'user': user, 'wake': asyncio.Event()}
        q = deque()
        mgr.bind(name, sess, q, sess['wake'])
        clients[name] = (sess, q)
    return store, mgr, clock, clients


def ops(q):
    out = list(q)
    q.clear()
    return out


def test_timeout_releases_floor(tmp_path):
    store, mgr, clock, cl = make_mgr(tmp_path)
    assert mgr.next_expiry() is None and mgr.wait_timeout(5.0) == 5.0
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': 'all'})
    ops(cl['k3'][1])
    assert mgr.next_expiry() == pytest.approx(60.0)
    assert mgr.wait_timeout(5.0) == 5.0
    clock.t += 58
    assert mgr.wait_timeout(5.0) == pytest.approx(2.0)
    clock.t += 1.99
    assert mgr.wait_timeout(5.0) == pytest.approx(0.05)
    clock.t += 3
    mgr.tick()
    msgs = ops(cl['k3'][1])
    assert [m['op'] for m in msgs] == ['ptt_state']
    assert msgs[0]['state'] == 'idle' and msgs[0]['reason'] == 'timeout'
    assert mgr.floors == {}
    mgr.handle('k3', {'op': 'ptt_start', 'net_id': 'all'})
    assert ops(cl['k3'][1])[0]['op'] == 'ptt_ok'


def test_audio_after_expiry_is_not_speaker(tmp_path):
    store, mgr, clock, cl = make_mgr(tmp_path)
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': 'all'})
    ops(cl['k2'][1])
    clock.t += 61
    mgr.handle('k2', {'op': 'ptt_audio', 'net_id': 'all', 'data': b64(10)})
    err = [m for m in ops(cl['k2'][1]) if m['op'] == 'ptt_error']
    assert err and err[0]['code'] == 'not_speaker'


# ── 3. 연결 끊김 ──
def test_disconnect_releases_floor(conn):
    a, b = conn('k2'), conn('k3')
    a.send_json({'op': 'ptt_start', 'net_id': 'all'})
    wait_op(a, 'ptt_ok')
    wait_op(b, 'ptt_state', state='tx')
    a._cm.__exit__(None, None, None)
    st = wait_op(b, 'ptt_state', state='idle')
    assert st['reason'] == 'disconnect'
    b.send_json({'op': 'ptt_start', 'net_id': 'all'})
    wait_op(b, 'ptt_ok')


def test_unbind_releases_floor(tmp_path):
    store, mgr, clock, cl = make_mgr(tmp_path)
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': 'all'})
    ops(cl['k3'][1])
    mgr.unbind('k2')
    msgs = ops(cl['k3'][1])
    assert msgs[0]['state'] == 'idle' and msgs[0]['reason'] == 'disconnect'
    assert 'k2' not in mgr._clients and mgr.floors == {}


# ── 4. 비밀 교신망 ──
def test_secret_net_blocks_non_members(env, conn):
    created = env.post('/api/nets', json={'name': '비밀망', 'password': 'abcd1234'},
                       headers={'Authorization': f'Bearer {token(env, "k2")}'})
    assert created.status_code == 200, created.text
    net = 'net:' + created.json()['id']
    k2, k3 = conn('k2'), conn('k3')
    k3.send_json({'op': 'ptt_start', 'net_id': net})
    err = wait_op(k3, 'ptt_error')
    assert err['code'] == 'forbidden' and err['message'] == '이 교신망에 접근할 수 없습니다'

    member = conn('flag')
    env.store.add_net_member(user_of(env.store, 'k2'), net[4:], user_of(env.store, 'flag')['id'])
    k2.send_json({'op': 'ptt_start', 'net_id': net})
    wait_op(k2, 'ptt_ok')
    assert wait_op(member, 'ptt_state')['net_id'] == net
    k2.send_json({'op': 'ptt_audio', 'net_id': net, 'data': b64(100)})
    assert wait_op(member, 'ptt_audio')['size'] == 100
    # k3 는 상태·오디오 어느 것도 받지 못한다
    assert [m for m in seen_until_sync(k3) if m['op'] in ('ptt_state', 'ptt_audio')] == []


def test_secret_net_queue_isolation_and_admin_needs_membership(tmp_path):
    store, mgr, clock, cl = make_mgr(tmp_path)
    net = store.create_net(user_of(store, 'k2'), '비밀', 'x')
    nid = 'net:' + net['id']
    assert mgr.can_access(user_of(store, 'k2'), nid)
    assert not mgr.can_access(user_of(store, 'k3'), nid)
    assert not mgr.can_access(user_of(store, 'adm'), nid)  # 관리자도 멤버여야 한다
    assert not mgr.can_access(user_of(store, 'k2'), 'net:없는망')
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': nid})
    mgr.handle('k2', {'op': 'ptt_audio', 'net_id': nid, 'data': b64(50)})
    assert ops(cl['k3'][1]) == [] and ops(cl['adm'][1]) == []
    # 중간에 멤버십이 사라진 세션에는 흘러가지 않는다
    store.add_net_member(user_of(store, 'k2'), net['id'], user_of(store, 'k3')['id'])
    mgr.handle('k2', {'op': 'ptt_audio', 'net_id': nid, 'data': b64(50)})
    assert [m['op'] for m in ops(cl['k3'][1])] == ['ptt_audio']
    with store._conn() as c:
        c.execute('DELETE FROM net_members WHERE net_id=? AND user_id=?', (net['id'], user_of(store, 'k3')['id']))
    mgr.handle('k2', {'op': 'ptt_audio', 'net_id': nid, 'data': b64(50)})
    assert ops(cl['k3'][1]) == []


# ── 5. 제대 계통 ──
def test_unit_branch_access(env, conn):
    k2, k3, flag, adm = conn('k2'), conn('k3'), conn('flag'), conn('adm')
    k2.send_json({'op': 'ptt_start', 'net_id': 'unit:K2'})
    wait_op(k2, 'ptt_ok')
    k2.send_json({'op': 'ptt_start', 'net_id': 'unit:FLAG'})
    wait_op(k2, 'ptt_ok')
    k3.send_json({'op': 'ptt_start', 'net_id': 'unit:K2'})
    assert wait_op(k3, 'ptt_error')['code'] == 'forbidden'
    flag.send_json({'op': 'ptt_start', 'net_id': 'unit:K2'})
    wait_op(flag, 'ptt_ok')
    adm.send_json({'op': 'ptt_start', 'net_id': 'unit:K3'})
    wait_op(adm, 'ptt_ok')


def test_bad_net_ids_do_not_raise(tmp_path):
    store, mgr, clock, cl = make_mgr(tmp_path)
    for bad in (None, 5, [], {}, '', 'unit:', 'net:a b', 'x:y', 'unit:' + 'a' * 65, 'all\n'):
        mgr.handle('k2', {'op': 'ptt_start', 'net_id': bad})
        mgr.handle('k2', {'op': 'ptt_audio', 'net_id': bad, 'data': 'AA=='})
        mgr.handle('k2', {'op': 'ptt_stop', 'net_id': bad})
    codes = {m['code'] for m in ops(cl['k2'][1]) if m['op'] == 'ptt_error'}
    assert codes <= {'bad_net', 'not_speaker'} and 'bad_net' in codes
    mgr.handle('nobody', {'op': 'ptt_start', 'net_id': 'all'})
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': 'all', 'codec': 5, 'sample_rate': 'x', 'record': []})
    for data in (None, 7, ['a'], 'é'):  # 위반 5회 미만 (abuse 해제 방지)
        mgr.handle('k2', {'op': 'ptt_audio', 'net_id': 'all', 'data': data})
    assert mgr.floors['all'].sample_rate == 16000 and mgr.floors['all'].codec == 'pcm16le'


# ── 6. 청크 크기·형식·레이트 ──
def test_chunk_size_and_format_guards(conn):
    a, b = conn('k2'), conn('k3')
    a.send_json({'op': 'ptt_start', 'net_id': 'all'})
    wait_op(a, 'ptt_ok')
    wait_op(b, 'ptt_state')
    a.send_json({'op': 'ptt_audio', 'net_id': 'all', 'data': b64(65537)})
    assert wait_op(a, 'ptt_error')['code'] == 'chunk_too_large'
    a.send_json({'op': 'ptt_audio', 'net_id': 'all', 'data': '***not base64***'})
    assert wait_op(a, 'ptt_error')['code'] == 'bad_audio'
    assert [m for m in seen_until_sync(b) if m['op'] == 'ptt_audio'] == []
    a.send_json({'op': 'ptt_audio', 'net_id': 'all', 'data': b64(65536)})
    assert wait_op(b, 'ptt_audio')['size'] == 65536


def test_rate_limit_and_abuse(tmp_path):
    store, mgr, clock, cl = make_mgr(tmp_path, max_chunks_per_sec=3)
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': 'all'})
    ops(cl['k2'][1]), ops(cl['k3'][1])
    for _ in range(3):
        mgr.handle('k2', {'op': 'ptt_audio', 'net_id': 'all', 'data': b64(10)})
    assert [m['op'] for m in ops(cl['k3'][1])] == ['ptt_audio'] * 3
    mgr.handle('k2', {'op': 'ptt_audio', 'net_id': 'all', 'data': b64(10)})
    assert [m['code'] for m in ops(cl['k2'][1])] == ['rate_limited']
    assert ops(cl['k3'][1]) == []
    clock.t += 1.1  # 윈도우가 지나면 다시 허용
    mgr.handle('k2', {'op': 'ptt_audio', 'net_id': 'all', 'data': b64(10)})
    assert [m['op'] for m in ops(cl['k3'][1])] == ['ptt_audio']
    # 위반 5회 누적 → 잠금 해제(abuse)
    ops(cl['k2'][1])
    for _ in range(5):
        mgr.handle('k2', {'op': 'ptt_audio', 'net_id': 'all', 'data': '!!'})
    assert mgr.floors == {}
    assert ops(cl['k3'][1])[-1]['reason'] == 'abuse'


def test_byte_rate_limit(tmp_path):
    store, mgr, clock, cl = make_mgr(tmp_path, max_bytes_per_sec=100)
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': 'all'})
    ops(cl['k2'][1])
    mgr.handle('k2', {'op': 'ptt_audio', 'net_id': 'all', 'data': b64(60)})
    mgr.handle('k2', {'op': 'ptt_audio', 'net_id': 'all', 'data': b64(60)})
    assert [m['code'] for m in ops(cl['k2'][1])] == ['rate_limited']


# ── 7. 중계 ──
def test_audio_relay_broadcast(conn, env):
    a, b, c = conn('k2'), conn('k3'), conn('flag')
    a.send_json({'op': 'ptt_start', 'net_id': 'all'})
    wait_op(a, 'ptt_ok')
    wait_op(b, 'ptt_state'), wait_op(c, 'ptt_state')
    payload = b64(320, b'\x07')
    a.send_json({'op': 'ptt_audio', 'net_id': 'all', 'data': payload})
    k2_id = user_of(env.store, 'k2')['id']
    for ws in (b, c):
        m = wait_op(ws, 'ptt_audio')
        assert m['data'] == payload and m['seq'] == 1 and m['size'] == 320
        assert m['from']['user_id'] == k2_id and m['net_id'] == 'all'
    # 화자 본인에게는 echo 되지 않는다
    assert [m for m in seen_until_sync(a) if m['op'] == 'ptt_audio'] == []
    # 송신권 없는 사람은 not_speaker
    b.send_json({'op': 'ptt_audio', 'net_id': 'all', 'data': payload})
    assert wait_op(b, 'ptt_error')['code'] == 'not_speaker'


def test_sync_lists_accessible_floors(tmp_path):
    store, mgr, clock, cl = make_mgr(tmp_path)
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': 'unit:K2'})
    mgr.handle('k3', {'op': 'ptt_start', 'net_id': 'all'})
    ops(cl['k3'][1])
    mgr.handle('k3', {'op': 'ptt_sync'})
    items = ops(cl['k3'][1])[0]['items']
    assert [i['net_id'] for i in items] == ['all']  # k3 는 unit:K2 에 접근 불가
    mgr.handle('flag', {'op': 'ptt_sync'})
    floors = [m for m in ops(cl['flag'][1]) if m['op'] == 'ptt_floors']
    assert {i['net_id'] for i in floors[0]['items']} == {'unit:K2', 'all'}


def test_preempt_and_queue_overflow(tmp_path):
    store, mgr, clock, cl = make_mgr(tmp_path, max_queue=4)
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': 'all'})
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': 'unit:K2'})
    states = [m for m in ops(cl['k3'][1]) if m['op'] == 'ptt_state']
    assert [(s['net_id'], s['state'], s['reason']) for s in states] == [('all', 'tx', None), ('all', 'idle', 'preempted')]
    assert set(mgr.floors) == {'unit:K2'}
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': 'all'})
    ops(cl['k3'][1])
    # k3 의 큐를 오디오로 채운다 → 가장 오래된 오디오가 밀려난다
    q = cl['k3'][1]
    for _ in range(6):
        mgr.handle('k2', {'op': 'ptt_audio', 'net_id': 'all', 'data': b64(10)})
    assert len(q) == 4 and [m['seq'] for m in q] == [3, 4, 5, 6]
    mgr.handle('k2', {'op': 'ptt_stop', 'net_id': 'all'})  # 상태 메시지는 오디오를 밀어내고 들어간다
    assert len(q) == 4 and q[-1]['op'] == 'ptt_state'


# ── 8. 기록 ──
def msgs_of(store):
    return [o for o in store.live_objects('msg')]


def test_recording_saved_as_wav_msg(env, conn):
    a = conn('k2')
    a.send_json({'op': 'ptt_start', 'net_id': 'all', 'record': True, 'codec': 'pcm16le', 'sample_rate': 16000})
    wait_op(a, 'ptt_ok')
    for _ in range(2):
        a.send_json({'op': 'ptt_audio', 'net_id': 'all', 'data': b64(8000, b'\x10')})
    a.send_json({'op': 'ptt_stop', 'net_id': 'all'})
    wait_op(a, 'ptt_state', state='idle')
    ptt_msgs = [o for o in msgs_of(env.store) if o['data'].get('ptt')]
    assert len(ptt_msgs) == 1
    data = ptt_msgs[0]['data']
    assert data['channel'] == 'all' and data['file']['mime'] == 'audio/wav'
    raw = (env.data_dir / 'files' / data['file']['id']).read_bytes()
    assert raw[:4] == b'RIFF' and len(raw) == 44 + 16000
    assert data['file']['size'] == len(raw)
    with wave.open(BytesIO(raw)) as w:
        assert (w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()) == (1, 2, 16000, 8000)


def test_no_record_creates_no_msg(env, conn):
    a = conn('k2')
    a.send_json({'op': 'ptt_start', 'net_id': 'all'})
    wait_op(a, 'ptt_ok')
    a.send_json({'op': 'ptt_audio', 'net_id': 'all', 'data': b64(8000)})
    a.send_json({'op': 'ptt_stop', 'net_id': 'all'})
    wait_op(a, 'ptt_state', state='idle')
    assert [o for o in msgs_of(env.store) if o['data'].get('ptt')] == []


def test_recording_failure_and_short_clip(tmp_path):
    calls = []
    store, mgr, clock, cl = make_mgr(tmp_path, on_recording=lambda *a: calls.append(a) or 1 / 0)
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': 'all', 'record': True})
    mgr.handle('k2', {'op': 'ptt_audio', 'net_id': 'all', 'data': b64(100)})
    mgr.handle('k2', {'op': 'ptt_stop', 'net_id': 'all'})  # 0.2초 미만 → 저장 안 함
    assert calls == [] and mgr.floors == {}
    mgr.handle('k2', {'op': 'ptt_start', 'net_id': 'all', 'record': True})
    ops(cl['k3'][1])
    mgr.handle('k2', {'op': 'ptt_audio', 'net_id': 'all', 'data': b64(8000)})
    mgr.handle('k2', {'op': 'ptt_stop', 'net_id': 'all'})
    assert len(calls) == 1 and calls[0][2][:4] == b'RIFF' and calls[0][3] == pytest.approx(0.25)
    assert ops(cl['k3'][1])[-1]['state'] == 'idle'  # 저장이 실패해도 해제는 진행된다


def test_pcm16_wav_header():
    raw = pcm16_wav(b'\x00\x00' * 8000, 8000)
    with wave.open(BytesIO(raw)) as w:
        assert (w.getnchannels(), w.getsampwidth(), w.getframerate()) == (1, 2, 8000)
