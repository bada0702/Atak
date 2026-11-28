import asyncio
import json
import socket
import struct

import pytest

from gateway.multicast import ConfigError, Multicast, contact_target, validate
from gateway.targets import TargetBook
from gateway.upstream import Upstream

from test_app import auth_header, env  # noqa: F401  (픽스처 재사용)

GROUP = '239.0.0.1'


def test_validate_rejects_bad_config():
    assert validate({})['group'] == GROUP and validate({})['port'] == 5007
    for bad in ({'group': '10.0.0.1'}, {'group': 'abc'}, {'port': 0}, {'ttl': 99}, {'iface': 'eth0'}):
        with pytest.raises(ConfigError):
            validate(bad)


def test_receive_feeds_targets_and_ignores_own_and_echo(tmp_path):
    book = TargetBook()
    up = Upstream('ws://127.0.0.1:1/ws', False, book)
    m = Multicast(tmp_path / 'm.json', up, contacts=list, positions=list, is_own=lambda oid: oid == 'abc')
    pkt = lambda d: json.dumps(d).encode()
    m.received(pkt({'action': 'upsert', 'target': {'id': 'manual-1', 'latitude': 37.4, 'longitude': 126.0, 'status': 'enemy'},
                    'from_ares': False}), ('10.0.0.5', 5007))
    m.received(pkt({'action': 'alert_level', 'data': {'level': 'YELLOW'}}), ('10.0.0.5', 5007))
    # 자기가 보낸 것, 내 모바일 표적이 되돌아온 것, 깨진 패킷은 버린다
    m.received(pkt({'action': 'upsert', 'origin': m.origin, 'target': {'id': 'x', 'latitude': 1, 'longitude': 1}}), ('h', 1))
    m.received(pkt({'action': 'upsert', 'target': {'id': 'mobile-abc', 'latitude': 1, 'longitude': 1}}), ('h', 1))
    m.received(b'\xff{', ('h', 1))
    assert set(book.view(None)) == {'manual-1'}
    assert up.alert_level == 'YELLOW'
    assert up.status()['connected'] and up.source == 'multicast'  # 단말에 ATHENA 연결로 보인다
    assert m.rx == 2 and m.dropped == 1
    m.received(pkt({'action': 'delete', 'id': 'manual-1'}), ('10.0.0.5', 5007))
    assert book.view(None) == {}


def test_contact_target_shape():
    t = contact_target({'id': 'c1', 'updated_at': '2026-11-15T00:00:00+00:00', 'data': {
        'geom': {'type': 'Point', 'coordinates': [125.9, 37.4]}, 'label': '적 고속정', 'affiliation': 'enemy', 'symbol': 'ship'}})
    assert t == {'id': 'mobile-c1', 'name': '적 고속정', 'type': 'ship', 'status': 'enemy', 'latitude': 37.4,
                 'longitude': 125.9, 'symbol': 'ship', 'last_update': '2026-11-15T00:00:00+00:00'}


def test_api_admin_only_and_validation(env):  # noqa: F811
    flag = auth_header(env, 'flag')
    assert env.get('/api/multicast', headers=flag).json()['config']['group'] == GROUP
    assert env.put('/api/multicast', headers=flag, json={'enabled': True}).status_code == 403
    env.store.set_role('flag', 'admin')
    admin = auth_header(env, 'flag')
    assert env.put('/api/multicast', headers=admin, json={'group': '10.0.0.1'}).status_code == 400
    res = env.put('/api/multicast', headers=admin, json={'enabled': False, 'group': '239.0.0.2', 'port': 5008})
    assert res.status_code == 200 and res.json()['config']['port'] == 5008 and not res.json()['running']
    assert env.get('/api/multicast', headers=admin).json()['config']['group'] == '239.0.0.2'


def _listener(port):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    if hasattr(socket, 'SO_REUSEPORT'):
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
    s.bind(('', port))
    from gateway.multicast import local_ipv4
    err = None
    for ip in ['0.0.0.0', *local_ipv4()]:  # 윈도우는 0.0.0.0 참가가 안 될 수 있다 → 이 PC 주소로
        try:
            s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, struct.pack('4s4s', socket.inet_aton(GROUP), socket.inet_aton(ip)))
            break
        except OSError as e:
            err = e
    else:
        s.close()
        raise err or OSError('인터페이스 없음')
    s.settimeout(2)
    return s


def test_real_socket_send_and_receive(tmp_path):
    """실제 멀티캐스트 소켓으로 보내고 받는다 (이 PC 에서 멀티캐스트를 못 쓰면 건너뛴다)."""
    port = 15007
    try:
        other = _listener(port)
    except OSError as e:
        pytest.skip(f'멀티캐스트 불가: {e}')

    async def run():
        book = TargetBook()
        contacts = [{'id': 'c1', 'kind': 'contact', 'scope': 'all', 'updated_at': 't',
                     'data': {'geom': {'type': 'Point', 'coordinates': [126.0, 37.0]}, 'affiliation': 'enemy', 'symbol': 'ship'}}]
        m = Multicast(tmp_path / 'm.json', Upstream('ws://127.0.0.1:1/ws', False, book), contacts=lambda: contacts, positions=list)
        st = await m.configure({'enabled': True, 'port': port, 'send_contacts': True})
        assert st['running'], st
        # 연결하면 전체 표적을 요청하고(sync_request), 보낼 접촉 보고를 한 번 보낸다 → ATHENA 역할이 받는다
        msg = json.loads(await asyncio.to_thread(lambda: other.recv(65536)))
        assert msg['action'] == 'sync_request'
        msg = json.loads(await asyncio.to_thread(lambda: other.recv(65536)))
        assert msg['action'] == 'upsert' and msg['target']['id'] == 'mobile-c1' and msg['origin'] == m.origin
        # ATHENA 역할이 보낸 표적은 게이트웨이 표적 목록에 들어온다
        other.sendto(json.dumps({'action': 'upsert', 'target': {'id': 'manual-9', 'latitude': 37.1, 'longitude': 126.1}}).encode(),
                     (GROUP, port))
        for _ in range(40):
            if 'manual-9' in book.view(None):
                break
            await asyncio.sleep(0.05)
        assert 'manual-9' in book.view(None)
        m.stop()

    try:
        asyncio.run(run())
    finally:
        other.close()


def test_marker_target_shape():
    t = contact_target({'id': 'm1', 'kind': 'marker', 'updated_at': 'T', 'data': {
        'geom': {'type': 'Point', 'coordinates': [126.0, 37.5]}, 'icon': 'cp', 'tn': 'M0003'}})
    assert t == {'id': 'mobile-m1', 'tn': 'M0003', 'name': '검문소', 'type': 'land', 'status': 'unidentified',
                 'latitude': 37.5, 'longitude': 126.0, 'symbol': 'land_point', 'last_update': 'T'}


def test_markers_are_sent_with_contacts(tmp_path):
    sent = []
    m = Multicast(tmp_path / 'm.json', Upstream('ws://127.0.0.1:1/ws', False, TargetBook()), contacts=list, positions=list)
    m.config['send_contacts'] = True
    m._send = sent.append
    pt = {'geom': {'type': 'Point', 'coordinates': [126.0, 37.5]}}
    m.object_changed({'id': 'm1', 'kind': 'marker', 'scope': 'all', 'data': pt})
    m.object_changed({'id': 'l1', 'kind': 'line', 'scope': 'all', 'data': {}})
    m.object_changed({'id': 'm1', 'kind': 'marker', 'deleted': True, 'scope': 'all', 'data': {}})
    assert [x['action'] for x in sent] == ['upsert', 'delete'] and sent[1]['id'] == 'mobile-m1'


def test_periodic_resend(tmp_path):
    """ATHENA 가 나중에 켜져도 받도록 보낼 것을 주기적으로 다시 보낸다."""
    sent = []
    contacts = [{'id': 'c1', 'kind': 'contact', 'scope': 'all', 'updated_at': 't',
                 'data': {'geom': {'type': 'Point', 'coordinates': [126.0, 37.0]}}}]

    async def run():
        m = Multicast(tmp_path / 'm.json', Upstream('ws://127.0.0.1:1/ws', False, TargetBook()), contacts=lambda: contacts, positions=list)
        m.refresh_s = 0.05
        m._open_socket = lambda: None
        m._send = sent.append

        async def fake_endpoint(*a, **k):
            class T:
                def close(self): pass
            return T(), None
        asyncio.get_running_loop().create_datagram_endpoint = fake_endpoint
        await m.configure({'enabled': True, 'send_contacts': True})
        await asyncio.sleep(0.18)
        m.stop()
        n = len(sent)
        await asyncio.sleep(0.1)
        return n

    n = asyncio.run(run())
    upserts = [x for x in sent if x['action'] == 'upsert']
    assert len(upserts) >= 3  # 연결 때 1번 + 주기 재전송
    assert len(sent) == n     # 끊으면 멈춘다


def test_sync_resends_deletes(tmp_path):
    """ATHENA 가 꺼져 있을 때 지운 표적도 나중에 내려가도록 삭제를 다시 보낸다."""
    sent = []
    m = Multicast(tmp_path / 'm.json', Upstream('ws://127.0.0.1:1/ws', False, TargetBook()),
                  contacts=list, positions=list, removed=lambda: ['c9', 'm7'])
    m.config['send_contacts'] = True
    m._send = sent.append
    m.sync_all()
    assert [(x['action'], x['id']) for x in sent] == [('delete', 'mobile-c9'), ('delete', 'mobile-m7')]


def test_sync_all_paces_packets(tmp_path):
    """Wi-Fi 멀티캐스트 손실을 줄이려고 전체 재전송을 한꺼번에 보내지 않고 간격을 두어 보낸다."""
    import time
    from gateway import multicast
    times = []
    contacts = [{'id': f'c{i}', 'kind': 'contact', 'scope': 'all', 'updated_at': 't',
                 'data': {'geom': {'type': 'Point', 'coordinates': [126.0, 37.0]}}} for i in range(3)]

    async def run():
        m = Multicast(tmp_path / 'm.json', Upstream('ws://127.0.0.1:1/ws', False, TargetBook()),
                      contacts=lambda: contacts, positions=list)
        m.config['send_contacts'] = True
        m._send = lambda msg: times.append(time.monotonic())
        m.sync_all()
        assert len(times) == 1  # 첫 패킷은 바로
        await asyncio.sleep(multicast.SEND_GAP_S * 3 + 0.1)

    asyncio.run(run())
    assert len(times) == 3
    assert all(b - a >= multicast.SEND_GAP_S * 0.8 for a, b in zip(times, times[1:]))


def test_store_removed_mobile_targets(tmp_path):
    from gateway.auth import hash_password
    from gateway.store import Store
    s = Store(tmp_path / 'x.db')
    s.add_unit('U', 'U', 'vessel')
    s.add_user('u', 'U', 'U', hash_password('pw-12345678'))
    u = s.get_user_by_username('u')
    pt = {'geom': {'type': 'Point', 'coordinates': [126.0, 37.0]}}
    for oid, scope in (('keep', 'all'), ('gone', 'all'), ('mine', 'unit')):
        s.put_object(u, oid, 'contact', pt, scope)
    s.put_object(u, 'line', 'line', {'geom': {'type': 'LineString', 'coordinates': [[126, 37], [126.1, 37.1]]}})
    s.delete_object(u, 'gone')
    s.delete_object(u, 'line')
    assert sorted(s.removed_mobile_targets(hours=24)) == ['gone', 'mine']


def test_peer_mobile_gateway_targets(tmp_path):
    """다른 아테나 모바일 게이트웨이가 보낸 mobile- 표적은 받고, ATHENA 전체 갱신에도 남고, 끊기면 내린다."""
    book = TargetBook()
    up = Upstream('ws://127.0.0.1:1/ws', False, book)
    m = Multicast(tmp_path / 'm.json', up, contacts=list, positions=list, is_own=lambda oid: oid in ('mine', 'pos-u1'))
    pkt = lambda d: json.dumps(d).encode()
    peer = {'action': 'upsert', 'origin': 'athena-mobile:other', 'target': {'id': 'mobile-c7', 'latitude': 37.2, 'longitude': 126.2, 'status': 'enemy'}}
    m.received(pkt(peer), ('10.0.0.9', 5007))
    m.received(pkt({**peer, 'target': {'id': 'mobile-pos-u9', 'latitude': 37.3, 'longitude': 126.3}}), ('10.0.0.9', 5007))
    # 내 것은 되돌아와도 버린다
    m.received(pkt({**peer, 'target': {'id': 'mobile-mine', 'latitude': 1, 'longitude': 1}}), ('10.0.0.9', 5007))
    m.received(pkt({**peer, 'target': {'id': 'mobile-pos-u1', 'latitude': 1, 'longitude': 1}}), ('10.0.0.9', 5007))
    assert set(book.view(None)) == {'mobile-c7', 'mobile-pos-u9'}
    assert not up.status()['connected']  # 모바일 게이트웨이는 ATHENA 가 아니다
    # ATHENA 가 전체 목록을 갈아 끼워도 다른 게이트웨이 표적은 남는다
    book.replace_all([{'id': 'a1', 'latitude': 37, 'longitude': 126}])
    assert set(book.view(None)) == {'a1', 'mobile-c7', 'mobile-pos-u9'}
    # 삭제를 받으면 내린다
    m.received(pkt({'action': 'delete', 'id': 'mobile-c7', 'origin': 'athena-mobile:other'}), ('10.0.0.9', 5007))
    assert set(book.view(None)) == {'a1', 'mobile-pos-u9'}
    # 재전송이 끊기면 내린다
    import time
    book.prune_peers(time.time() + 61, 60)
    assert set(book.view(None)) == {'a1'}


def test_own_mobile_id(tmp_path):
    from gateway.app import _own_mobile_id
    from gateway.auth import hash_password
    from gateway.store import Store
    s = Store(tmp_path / 'x.db')
    s.add_unit('U', 'U', 'vessel')
    s.add_user('u', 'U', 'U', hash_password('pw-12345678'))
    u = s.get_user_by_username('u')
    s.put_object(u, 'c1', 'contact', {'geom': {'type': 'Point', 'coordinates': [126.0, 37.0]}}, 'all')
    is_own = _own_mobile_id(s)
    assert is_own('c1') and is_own(f"pos-{u['id']}")
    assert not is_own('c-other') and not is_own('pos-nobody')


def test_iface_auto_falls_back_to_local_address(tmp_path, monkeypatch):
    """자동(빈 값): 0.0.0.0 참가가 안 되면(윈도우 WinError 10065) 이 PC 주소를 차례로 시도한다."""
    import gateway.multicast as mc
    monkeypatch.setattr(mc, 'local_ipv4', lambda: ['10.0.0.7', '192.168.0.101'])
    m = Multicast(tmp_path / 'm.json', Upstream('ws://127.0.0.1:1/ws', False, TargetBook()), contacts=list, positions=list)
    tried = []

    def fake_join(_cfg, ip):
        tried.append(ip)
        if ip != '192.168.0.101':
            raise OSError(10065, '연결할 수 없는 호스트')
        return 'sock'
    monkeypatch.setattr(mc, '_join', fake_join)
    assert m._open_socket() == 'sock'
    assert tried == ['0.0.0.0', '10.0.0.7', '192.168.0.101'] and m.iface_in_use == '192.168.0.101'
    assert m.status()['local_ips'] == ['10.0.0.7', '192.168.0.101']


def test_iface_of_another_pc_falls_back_to_auto(tmp_path, monkeypatch):
    """같은 설정을 여러 PC 에서 쓸 때: 다른 PC 주소가 들어 있으면 경고만 하고 이 PC 주소로 연결한다."""
    import gateway.multicast as mc
    monkeypatch.setattr(mc, 'local_ipv4', lambda: ['192.168.0.101'])
    m = Multicast(tmp_path / 'm.json', Upstream('ws://127.0.0.1:1/ws', False, TargetBook()), contacts=list, positions=list)
    m.config['iface'] = '192.168.0.159'
    tried = []

    def fake_join(_cfg, ip):
        tried.append(ip)
        if ip == '0.0.0.0':
            raise OSError(10065, '연결할 수 없는 호스트')
        return 'sock'
    monkeypatch.setattr(mc, '_join', fake_join)
    assert m._open_socket() == 'sock'
    assert tried == ['0.0.0.0', '192.168.0.101'] and m.iface_in_use == '192.168.0.101'
    assert '192.168.0.159 는 이 PC 주소가 아니라 자동으로 연결합니다 (이 PC: 192.168.0.101)' in m.status()['warning']


def test_targets_from_other_athena_survive_local_refresh(tmp_path):
    """여러 ATHENA: 다른 ATHENA 표적은 자기 ATHENA(DB) 전체 갱신에 지워지지 않고, 소식이 끊기면 만료된다."""
    import time
    import gateway.multicast as mc
    book = TargetBook()
    up = Upstream('ws://127.0.0.1:1/ws', False, book)
    m = Multicast(tmp_path / 'm.json', up, contacts=list, positions=list)
    pkt = lambda d: json.dumps(d).encode()
    other = ('192.168.0.159', 5007)
    m.received(pkt({'action': 'upsert', 'target': {'id': 'B0007', 'latitude': 37.5, 'longitude': 126.1, 'status': 'enemy'}}), other)
    m.received(pkt({'action': 'targets_update', 'data': [{'id': 'B0008', 'latitude': 37.6, 'longitude': 126.2}]}), other)
    # 자기 ATHENA(직접 연동) 가 목록을 갈아 끼워도 남는다
    book.replace_all([{'id': 'A0001', 'latitude': 37.0, 'longitude': 126.0}])
    book.replace_all([{'id': 'A0001', 'latitude': 37.0, 'longitude': 126.0}, {'id': 'A0002', 'latitude': 37.1, 'longitude': 126.0}])
    assert set(book.view(None)) == {'A0001', 'A0002', 'B0007', 'B0008'}
    # 자기 ATHENA 에서 지워진 표적은 멀티캐스트 사본도 내린다
    m.received(pkt({'action': 'upsert', 'target': {'id': 'A0002', 'latitude': 37.1, 'longitude': 126.0}}), other)
    book.replace_all([{'id': 'A0001', 'latitude': 37.0, 'longitude': 126.0}])
    assert 'A0002' not in book.view(None)
    # 삭제 메시지
    m.received(pkt({'action': 'delete', 'id': 'B0008'}), other)
    assert set(book.view(None)) == {'A0001', 'B0007'}
    # 모바일 표적(60초)보다 길게(ATHENA_TTL_S) 유지되다가 만료
    book.prune_peers(time.time() + 120, mc.PEER_TTL_S)
    assert 'B0007' in book.view(None)
    book.prune_peers(time.time() + mc.ATHENA_TTL_S + 1, mc.PEER_TTL_S)
    assert set(book.view(None)) == {'A0001'}


def test_periodic_sync_request(tmp_path):
    """ATHENA 는 바뀔 때만 보내므로 주기적으로 전체 재전송을 요청한다."""
    import gateway.multicast as mc
    sent = []
    m = Multicast(tmp_path / 'm.json', Upstream('ws://127.0.0.1:1/ws', False, TargetBook()), contacts=list, positions=list)
    m._send = sent.append
    m.request_sync()
    assert sent[-1]['action'] == 'sync_request' and m._last_sync_req > 0


def test_open_group_socket_on_loopback():
    from gateway.multicast import open_group_socket
    probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    probe.bind(('', 0))
    port = probe.getsockname()[1]
    probe.close()
    sock, _iface, _warning = open_group_socket({'group': '239.0.0.9', 'port': port, 'iface': '', 'ttl': 1})
    try:
        sock.setblocking(True)
        sock.settimeout(2)
        sock.sendto(b'ping', ('239.0.0.9', port))
        data, _ = sock.recvfrom(64)
        assert data == b'ping'
    finally:
        sock.close()
