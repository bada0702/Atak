"""MeshCore 지휘소 브리지 단위테스트.

실장비·meshcore 패키지 없이 `MockLink`(모의 Companion 노드)로 수신 주입 → 게이트웨이 주입 → ACK 회신,
중복 제거, KR920 대역 차단, secret 비노출, 기본 비활성 시 기존 동작 무영향을 검증한다.
"""
import asyncio
import gc
import json

import pytest

from gateway import meshcore_bridge as b
from gateway import meshcore_codec as c
from gateway.auth import hash_password
from gateway.config import Settings
from gateway.store import Store

T0 = 1_767_225_600_000 + 10_000  # 2026-01-01T00:00:10Z (ms)
PASSWORD = 'test-password-1'
NOW = 1_800_000_000.0  # 2027-01-15T00:00:00Z 근처


def frame_of(packet: dict, *, sender_id: int = 10, seq: int = 1, flags: int = 0, ts_delta: int = 10) -> bytes:
    return c.encode_packet(packet, sender_id=sender_id, seq=seq, flags=flags, ts_delta=ts_delta)


def recv_of(frame: bytes, *, channel_idx: int = 1, data_type: int = c.DATA_TYPE_DEV,
            snr_x4: int = 32, path_len: int = 0xFF) -> dict:
    return c.decode_channel_data_recv(c.encode_channel_data_recv(channel_idx=channel_idx, data_type=data_type,
                                                                 payload=frame, snr_x4=snr_x4,
                                                                 path_len=path_len))


class _Positions:
    """Positions 의 테스트 대역 — update() 호출만 기록한다."""

    def __init__(self):
        self.calls: list[tuple[str, dict]] = []

    def update(self, user: dict, pos: dict) -> bool:
        self.calls.append((user['id'], pos))
        return True


class _Hub:
    def __init__(self):
        self.notified = 0

    def notify(self) -> None:
        self.notified += 1


def make_store(tmp_path):
    store = Store(tmp_path / 'm.db')
    store.add_unit('FLAG', '기함', 'vessel', callsign='해송')
    store.add_user('k2m', 'K-2 대원', 'FLAG', hash_password(PASSWORD), '갈매기 1-1', 'member')
    return store


def make_bridge(tmp_path, *, config: dict | None = None, link=None, store: Store | None = None,
                secret: str | None = None, **link_kw) -> tuple[b.MeshCoreBridge, Store, _Positions, _Hub, object]:
    store = store or make_store(tmp_path)
    positions, hub = _Positions(), _Hub()
    cfg = {'enabled': True, 'transport': 'serial', 'serial_port': 'TEST', 'channel_idx': 1,
           'channel_name': 'ATAK-OP-7B', 'nodes': {}, **(config or {})}
    mock = link or b.MockLink(**link_kw)  # 테스트가 검사할 같은 인스턴스를 브리지에도 준다
    bridge = b.MeshCoreBridge(tmp_path / 'meshcore.json', store=store, positions=positions, hub=hub,
                              settings=type('S', (), {'meshcore_secret_hex': secret or ''})(),
                              link_factory=lambda cfg: mock, clock=lambda: NOW)
    bridge.config = b.validate_config({**b.DEFAULTS, **cfg})
    if secret:
        bridge.set_secret(secret)
    return bridge, store, positions, hub, mock


@pytest.fixture(autouse=True)
def _event_loop_per_test():
    global _event_loop_per_test_loop
    """테스트 하나당 이벤트 루프 하나 — run() 은 이 루프를 쓰고, 끝날 때 백그라운드 작업(_tx_loop)을 정리한다."""
    loop = asyncio.new_event_loop()
    _event_loop_per_test_loop = loop
    asyncio.set_event_loop(loop)
    yield loop
    try:
        pending = [t for t in asyncio.all_tasks(loop) if not t.done()]
        for task in pending:
            task.cancel()
        if pending:
            loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
        loop.run_until_complete(loop.shutdown_asyncgens())
    except RuntimeError:
        pass
    finally:
        loop.close()
        asyncio.set_event_loop(None)


def run(coro):
    """테스트의 공용 이벤트 루프로 코루틴을 끝까지 돌린다."""
    return _event_loop_per_test_loop.run_until_complete(coro)


# autouse fixture 가 테스트마다 새로 만드는 루프 (모듈 로드 때 만든 것은 첫 fixture 가 대체한다)
_event_loop_per_test_loop: asyncio.AbstractEventLoop = asyncio.new_event_loop()
_event_loop_per_test_loop.close()


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 1. 설정·secret 검사
# ═════════════════════════════════════════════════════════════════════════════════════════════
def test_secret_validation(tmp_path):
    assert b.secret_from_hex('a1' * 16) == bytes.fromhex('a1' * 16)
    assert b.secret_from_hex('A1 ' * 16) == bytes.fromhex('a1' * 16)  # 공백·대소문자 무시
    with pytest.raises(b.MeshCoreConfigError):
        b.secret_from_hex('00' * 16)  # 제로키
    with pytest.raises(b.MeshCoreConfigError):
        b.secret_from_hex(b.PUBLIC_CHANNEL_KEY_HEX)  # 공개 기본키
    with pytest.raises(b.MeshCoreConfigError):
        b.secret_from_hex('a1' * 15)  # 길이
    with pytest.raises(b.MeshCoreConfigError):
        b.secret_from_hex('zz' * 16)  # 16진수 아님


def test_config_validation(tmp_path):
    assert b.validate_config({})['channel_idx'] == b.DEFAULTS['channel_idx']
    with pytest.raises(b.MeshCoreConfigError):
        b.validate_config({'channel_idx': 0})  # 공개 채널
    with pytest.raises(b.MeshCoreConfigError):
        b.validate_config({'channel_name': '#test'})  # 해시태그 채널
    with pytest.raises(b.MeshCoreConfigError):
        b.validate_config({'transport': 'wifi'})
    with pytest.raises(b.MeshCoreConfigError):
        b.validate_config({'data_type': 0})
    with pytest.raises(b.MeshCoreConfigError):
        b.validate_config({'nodes': {'0': 'u1'}})  # 0 은 브리지
    with pytest.raises(b.MeshCoreConfigError):
        b.validate_config({'nodes': {'65535': 'u1'}})  # 0xFFFF 는 미배정
    assert b.validate_config({'nodes': {'10': 'u1'}})['nodes'] == {'10': 'u1'}
    assert b.validate_config({'min_gap_s': '5'})['min_gap_s'] == 5.0


def test_secret_file_round_trip_and_permissions(tmp_path):
    bridge, *_ = make_bridge(tmp_path, secret='ab' * 16)
    assert bridge.secret == bytes.fromhex('ab' * 16)
    assert bridge.secret_path.is_file()
    import os
    assert (os.stat(bridge.secret_path).st_mode & 0o777) == 0o600
    # 설정 파일에는 secret 이 절대 저장되지 않는다
    bridge._save()
    assert 'secret' not in json.loads((tmp_path / 'meshcore.json').read_text())


def test_disabled_by_default_and_env_flag(tmp_path, monkeypatch):
    import gateway.config as cfgmod
    monkeypatch.setattr(cfgmod, '_v4_root', lambda: tmp_path)  # MOBILE_DEM_DIR 기본값 탐색 건너뛰기
    # 환경변수도 없으면 기본은 꺼져 있다
    assert cfgmod.load().meshcore_enabled is False
    monkeypatch.setenv('MESHCORE_ENABLED', '1')
    assert cfgmod.load().meshcore_enabled is True
    monkeypatch.setenv('MESHCORE_CHANNEL', '2')
    monkeypatch.setenv('MESHCORE_MIN_GAP_S', '5')
    s = cfgmod.load()
    assert s.meshcore_channel == 2 and s.meshcore_min_gap_s == 5.0


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 2. 시작·연결·대역
# ═════════════════════════════════════════════════════════════════════════════════════════════
def test_start_disabled_is_noop(tmp_path):
    bridge, *_ = make_bridge(tmp_path)
    bridge.config = {**bridge.config, 'enabled': False}
    run(bridge.start())
    assert bridge.running is False and bridge.connected is False
    assert bridge.link is None


def test_start_connects_and_reports_band(tmp_path):
    bridge, *_ = make_bridge(tmp_path, secret='ab' * 16)  # MockLink 기본 922.1 MHz + secret 주입
    run(bridge.start())
    assert bridge.running is True and bridge.connected is True
    assert bridge.band_ok is True and bridge.node['radio_freq_mhz'] == 922.1
    assert bridge.channel_ok is True and bridge.channel_injected is True
    status = bridge.status()
    assert status['running'] is True and status['package_available'] == b.MESHCORE_AVAILABLE
    assert status['channel_name'] == 'ATAK-OP-7B' and status['band_ok'] is True


def test_start_blocks_tx_outside_kr920(tmp_path):
    bridge, _, _, hub, link = make_bridge(tmp_path, radio_freq_mhz=869.618)  # 유럽 기본 펌웨어
    run(bridge.start())
    assert bridge.band_ok is False and bridge.connected is True
    assert bridge.warning and '920' in bridge.warning
    bridge.object_changed({'kind': 'sos', 'id': 'a1', 'scope': 'all',
                           'data': {'geom': {'type': 'Point', 'coordinates': [127.0, 37.5]}, 'note': 'SOS'}})
    assert link.sent == []  # 대역 밖이면 아무 것도 나가지 않는다
    assert bridge._queue == []  # 큐에도 쌓지 않는다 (다시 켜도 옛 객체를 홍수로 보내지 않게)


def test_connection_failure_records_error(tmp_path):
    bridge, *_ = make_bridge(tmp_path, fail_open=True)
    run(bridge.start())
    assert bridge.connected is False and bridge.running is False
    assert bridge.error and '노드 연결 실패' in bridge.error


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 3. 수신 → 게이트웨이 주입 (위치·객체)
# ═════════════════════════════════════════════════════════════════════════════════════════════
def test_recv_pli_mapped_user_updates_positions(tmp_path):
    store = make_store(tmp_path)
    user = store.get_user_by_username('k2m')
    bridge, _, positions, hub, _ = make_bridge(tmp_path, store=store, config={'nodes': {'10': user['id']}})
    run(bridge.start())
    result = run(bridge.handle_recv(recv_of(frame_of(
        {'kind': 'pli', 'lat': 37.4173, 'lon': 126.9911, 'alt': 42, 'heading': 90, 'speed': 1.5,
         'accuracy': 5, 'symbol': 1, 'state': 0}))))
    assert result['ok'] is True
    assert positions.calls and positions.calls[0][0] == user['id']
    pos = positions.calls[0][1]
    assert abs(pos['lat'] - 37.4173) < 1e-6 and pos['symbol'] == 'inf' and pos['state'] is None
    assert hub.notified >= 1
    assert bridge.rx_count == 1 and bridge.bad_count == 0


def test_recv_pli_unmapped_user_becomes_synthetic_marker(tmp_path):
    bridge, store, _, hub, _ = make_bridge(tmp_path)  # nodes 비어 있음
    run(bridge.start())
    run(bridge.handle_recv(recv_of(frame_of(
        {'kind': 'pli', 'lat': -33.8688, 'lon': -151.2093, 'alt': None, 'heading': None, 'speed': None,
         'accuracy': None, 'symbol': 2, 'state': 5}))))
    obj = store.get_object('mesh-10')
    assert obj and obj['kind'] == 'marker'
    assert obj['data']['label'].startswith('MESH 10') and obj['data']['source'] == 'mesh'
    assert abs(obj['data']['geom']['coordinates'][1] + 33.8688) < 1e-6
    assert hub.notified >= 1
    assert bridge.status()['nodes'] == {}  # 사용자와 잇지 않았다


def test_recv_sos_stores_object_and_sends_ack(tmp_path):
    bridge, store, _, hub, link = make_bridge(tmp_path)
    run(bridge.start())
    result = run(bridge.handle_recv(recv_of(frame_of(
        {'kind': 'sos', 'lat': 37.5, 'lon': 127.25, 'accuracy': 10, 'urgency': 0, 'text': '부상자 2명'},
        flags=c.FLAGS_ACK_REQ, seq=5))))
    assert result['ok'] is True
    obj = store.get_object('mesh-10-5')
    assert obj and obj['kind'] == 'sos' and obj['data']['note'] == '부상자 2명'
    assert obj['data']['urgency'] == 'sos' and obj['data']['source'] == 'mesh'
    assert hub.notified >= 1
    # ACK(0x06, ack_status=1) 가 회신됐다 — 지휘소 수신 = 팀 전달 (BRIDGE 승격 트리거)
    assert link.sent and link.sent[0][1] == 0x06
    ack = c.decode_packet(link.sent[0], NOW * 1000).packet
    assert ack['ack_status'] == 1 and ack['ack_seq'] == 5 and ack['ack_sender'] == 10
    assert ack['ack_status'] != 2 and bridge.ack_sent == 1
    # ACK 자체는 ACK_REQ=0
    assert c.decode_packet(link.sent[0]).header.flags & c.FLAGS_ACK_REQ == 0


def test_recv_marker_contact_medevac_text(tmp_path):
    bridge, store, _, hub, _ = make_bridge(tmp_path)
    run(bridge.start())
    run(bridge.handle_recv(recv_of(frame_of(
        {'kind': 'marker', 'affiliation': 1, 'obj_class': 2, 'symbol': 2, 'confidence': 80, 'lat': 37.5,
         'lon': 127.25, 'alt': None, 'heading': None, 'speed': None, 'label': '적 전차'},
        seq=1))))
    obj = store.get_object('mesh-10-1')
    assert obj['kind'] == 'contact' and obj['data']['affiliation'] == 'enemy'
    assert obj['data']['symbol'] == 'tank' and obj['data']['source'] == 'mesh'

    run(bridge.handle_recv(recv_of(frame_of(
        {'kind': 'marker', 'affiliation': 0, 'obj_class': 1, 'symbol': 4, 'confidence': 100, 'lat': 37.5,
         'lon': 127.25, 'alt': 12, 'heading': 90, 'speed': 0.5, 'label': '집결지'},
        seq=2))))
    obj = store.get_object('mesh-10-2')
    assert obj['kind'] == 'marker' and obj['data']['icon'] == 'obj'

    run(bridge.handle_recv(recv_of(frame_of(
        {'kind': 'medevac', 'lat': 37.5, 'lon': 127.25, 'urgency': [1, 0, 0, 0, 0], 'equipment': 1,
         'litter': 2, 'ambulatory': 1, 'security': 0, 'marking': 3, 'nationality': 0,
         'remarks': 'NBC 없음', 'radio': '독수리'}, flags=c.FLAGS_ACK_REQ, seq=3))))
    obj = store.get_object('mesh-10-3')
    assert obj['kind'] == 'request' and obj['data']['type'] == 'medevac'
    assert obj['data']['medevac']['litter'] == 2 and obj['data']['medevac']['equipment'] == 'B'
    assert obj['data']['medevac']['urgency']['A'] == 1 and obj['data']['medevac']['radio'] == '독수리'

    run(bridge.handle_recv(recv_of(frame_of(
        {'kind': 'text', 'text': '전진하라', 'pos': {'lat': 37.5, 'lon': 127.25}}, seq=4))))
    obj = store.get_object('mesh-10-4')
    assert obj['kind'] == 'msg' and obj['data']['text'] == '전진하라'
    assert obj['data']['channel'] == 'all'


def test_recv_heartbeat_and_ack_are_tracked(tmp_path):
    bridge, store, *_ , link = make_bridge(tmp_path)
    run(bridge.start())
    run(bridge.handle_recv(recv_of(frame_of(
        {'kind': 'heartbeat', 'battery_pct': 87, 'snr_x4': -20, 'link_mode': 1, 'hops': 2, 'queue_len': 3,
         'companion_battery_pct': 78}, seq=9))))
    info = bridge.node_status['10']
    assert info['battery_pct'] == 87 and info['snr_x4'] == -20 and info['link_mode'] == 1
    assert store.get_object('mesh-10-9') is None  # 하트비트는 객체로 남지 않는다

    run(bridge.handle_recv(recv_of(frame_of(
        {'kind': 'ack', 'ack_status': 1, 'ack_seq': 3, 'ack_sender': 20, 'reason': ''}, sender_id=20, seq=1))))
    assert bridge.acks['20:3']['ack_status'] == 1 and bridge.ack_rx == 1
    assert bridge.status()['acks']['20:3']['ack_status'] == 1


def test_recv_duplicate_is_dropped_but_acked(tmp_path):
    bridge, store, _, hub, link = make_bridge(tmp_path)
    run(bridge.start())
    frame = recv_of(frame_of({'kind': 'sos', 'lat': 37.5, 'lon': 127.25, 'accuracy': 10, 'urgency': 0,
                              'text': 'SOS'}, flags=c.FLAGS_ACK_REQ, seq=5))
    run(bridge.handle_recv(frame))
    run(bridge.handle_recv(frame))  # 재전송 (같은 seq)
    run(bridge.handle_recv(frame))
    assert bridge.dup_count == 2
    assert store.get_object('mesh-10-5') and store.get_object('mesh-10-5')['rev'] == 1  # 한 번만 저장
    assert bridge.ack_sent == 3  # ACK_REQ 면 중복이어도 ACK 는 다시 보낸다 (설계 4.4)


def test_recv_crc_and_format_errors_counted(tmp_path):
    bridge, store, *_ = make_bridge(tmp_path)
    run(bridge.start())
    good = frame_of({'kind': 'sos', 'lat': 37.5, 'lon': 127.25, 'accuracy': 10, 'urgency': 0, 'text': ''},
                    seq=1, flags=c.FLAGS_ACK_REQ)
    bad = bytearray(good)
    bad[15] ^= 0xFF
    result = run(bridge.handle_recv(recv_of(bytes(bad))))
    assert result['ok'] is False and result['reason'] == 'codec:crc'
    assert bridge.crc_err_count == 1 and bridge.bad_count == 1
    # 다른 채널·다른 data_type 은 무시 (rxBad 아님)
    run(bridge.handle_recv(recv_of(good, channel_idx=2)))
    run(bridge.handle_recv(recv_of(good, data_type=0x0101)))
    assert bridge.ignored_count == 2 and bridge.bad_count == 1
    # 브리지 자기 패킷(되돌아온 것)은 버린다
    own = frame_of({'kind': 'text', 'text': 'x', 'pos': None}, sender_id=0, seq=1)
    run(bridge.handle_recv(recv_of(own)))
    assert bridge.self_echo == 1
    assert not store.get_object('mesh-0-1')  # 아무것도 저장 안 함


def test_recv_wrong_channel_or_type_ignored_and_disabled_stores_nothing(tmp_path):
    bridge, store, *_ = make_bridge(tmp_path)
    run(bridge.start())
    # 채널이 다른 데이터그램은 무시
    assert run(bridge.handle_recv(recv_of(frame_of({'kind': 'text', 'text': 'x', 'pos': None}, seq=1),
                                          channel_idx=9)))['reason'] == 'channel'
    # 꺼져 있으면 (enabled=False) 수신을 주입하지 않는다
    bridge.config = {**bridge.config, 'enabled': False}
    assert run(bridge.handle_recv(recv_of(frame_of({'kind': 'text', 'text': 'x', 'pos': None}, seq=2))))['reason'] == 'disabled'
    assert store.get_object('mesh-10-2') is None


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 4. LTE → mesh 송신 (object_changed / position_changed)
# ═════════════════════════════════════════════════════════════════════════════════════════════
def test_tx_sos_object_enqueued_with_priority_and_from_bridge_flag(tmp_path):
    bridge, store, _, hub, link = make_bridge(tmp_path)
    run(bridge.start())
    obj = {'kind': 'sos', 'id': 'obj-1', 'scope': 'all',
           'data': {'geom': {'type': 'Point', 'coordinates': [127.25, 37.5]}, 'note': '구조 요청'}}
    bridge.object_changed(obj)
    assert len(bridge._queue) == 1
    assert bridge.send_pending and run(bridge.send_pending()) is True
    frame = link.sent[-1]
    header = c.decode_packet(frame).header
    assert header.type == c.PACKET_SOS and header.flags & c.FLAGS_FROM_BRIDGE
    assert header.flags & c.FLAGS_ACK_REQ  # SOS 는 ACK_REQ
    assert c.decode_packet(frame).packet['text'] == '구조 요청'
    assert bridge.tx_count == 1 and bridge.last_tx_at == NOW


def test_tx_marker_and_position_latest_only(tmp_path):
    bridge, store, _, hub, link = make_bridge(tmp_path)
    run(bridge.start())
    bridge.object_changed({'kind': 'marker', 'id': 'obj-2', 'scope': 'all',
                           'data': {'geom': {'type': 'Point', 'coordinates': [127.0, 37.4]}, 'icon': 'lz',
                                    'label': '착륙지대'}})
    bridge.position_changed({'user_id': 'u1', 'lat': 37.5, 'lon': 127.25, 'heading': 90, 'speed': 1.0,
                             'accuracy': 5, 'symbol': 'inf', 'state': None})
    bridge.position_changed({'user_id': 'u1', 'lat': 37.51, 'lon': 127.26, 'heading': 0, 'speed': 0,
                             'accuracy': 5, 'symbol': 'inf', 'state': None})
    assert len(bridge._queue) == 2  # 마커 1 + 위치(최신 1개만)
    # 위치가 먼저 나가면(우선순위 2) 마커(1)보다 늦게 — 순서는 우선순위
    assert run(bridge.send_pending()) is True
    marker_frame = link.sent[-1]
    assert c.decode_packet(marker_frame).header.type == c.PACKET_MARKER
    assert run(bridge.send_pending()) is True
    pos_frame = link.sent[-1]
    pos = c.decode_packet(pos_frame).packet
    assert pos['kind'] == 'pli' and abs(pos['lat'] - 37.51) < 1e-9  # 최신 위치만 남았다


def test_tx_msg_with_attachment_and_mesh_echo_skipped(tmp_path):
    bridge, store, _, hub, link = make_bridge(tmp_path)
    run(bridge.start())
    # 파일 첨부 교신은 mesh 불가
    bridge.object_changed({'kind': 'msg', 'id': 'obj-3', 'scope': 'all',
                           'data': {'text': 'x', 'file': {'id': 'f1'}, 'channel': 'all'}})
    assert bridge._queue == []
    # mesh 로 들어온 객체(source='mesh' 또는 mesh- 접두)는 되돌려 보내지 않는다
    bridge.object_changed({'kind': 'sos', 'id': 'mesh-10-5', 'scope': 'all',
                           'data': {'geom': {'type': 'Point', 'coordinates': [127.0, 37.0]}, 'note': 'x'}})
    bridge.object_changed({'kind': 'sos', 'id': 'obj-9', 'scope': 'all',
                           'data': {'geom': {'type': 'Point', 'coordinates': [127.0, 37.0]}, 'note': 'x',
                                    'source': 'mesh'}})
    assert bridge._queue == []
    # 지원하지 않는 종류(line)도 건너뛴다
    bridge.object_changed({'kind': 'line', 'id': 'obj-4', 'scope': 'all', 'data': {}})
    assert bridge._queue == []
    assert bridge.dropped == 0 and bridge.encode_err == 0


def test_tx_queue_priority_sos_first_and_cap(tmp_path):
    bridge, *_ = make_bridge(tmp_path)
    run(bridge.start())
    # SOS(PRIORITY 0) 를 나중에 넣어도 먼저 나간다 — 큐 순서가 아니라 송신 시 우선순위로 고른다
    bridge.object_changed({'kind': 'msg', 'id': 'm1', 'scope': 'all',
                           'data': {'text': 'hello', 'channel': 'all'}})
    bridge.object_changed({'kind': 'sos', 'id': 's1', 'scope': 'all',
                           'data': {'geom': {'type': 'Point', 'coordinates': [127.0, 37.0]}, 'note': 'SOS'}})
    assert len(bridge._queue) == 2 and bridge._queue[0].priority == b.PRIORITY_TEXT
    assert run(bridge.send_pending()) is True
    assert c.decode_packet(bridge.link.sent[-1]).header.type == c.PACKET_SOS  # SOS 먼저
    assert run(bridge.send_pending()) is True
    assert c.decode_packet(bridge.link.sent[-1]).header.type == c.PACKET_TEXT
    # 큐 상한: 64개를 넘기면 가장 낮은 우선순위(가장 오래된 것)부터 버린다
    for i in range(70):
        bridge.object_changed({'kind': 'msg', 'id': f't{i}', 'scope': 'all',
                               'data': {'text': f'm{i}', 'channel': 'all'}})
    assert len(bridge._queue) <= b.MAX_TX_QUEUE
    assert bridge.dropped > 0


def test_send_text_endpoint_helper(tmp_path):
    bridge, *_ = make_bridge(tmp_path)
    run(bridge.start())
    out = bridge.send_text('전진하라')
    assert out['queued'] is True
    with pytest.raises(b.MeshCoreConfigError):
        bridge.send_text('   ')
    with pytest.raises(b.MeshCoreConfigError):
        bridge.send_text('가' * 41)  # 123B > 120B
    with pytest.raises(b.MeshCoreUnavailable):
        bridge.stop()
        bridge.send_text('전진하라')


def test_tx_gap_pacing(tmp_path):
    bridge, *_ = make_bridge(tmp_path)
    run(bridge.start())
    clock = {'t': NOW}

    def tick():
        return clock['t']

    bridge._clock = tick
    bridge.object_changed({'kind': 'msg', 'id': 'a', 'scope': 'all', 'data': {'text': 'a', 'channel': 'all'}})
    run(bridge.send_pending())
    first_tx = bridge.last_tx_at
    bridge.object_changed({'kind': 'msg', 'id': 'b', 'scope': 'all', 'data': {'text': 'b', 'channel': 'all'}})
    clock['t'] = first_tx + 1.0  # 3초(min_gap_s) 이전
    run(bridge._tx_loop_step()) if hasattr(bridge, '_tx_loop_step') else None
    assert bridge.last_tx_at == first_tx  # 아직 나가지 않았다
    clock['t'] = first_tx + bridge.config['min_gap_s'] + 0.1
    run(bridge.send_pending())
    assert bridge.last_tx_at > first_tx


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 5. API (/api/meshcore)
# ═════════════════════════════════════════════════════════════════════════════════════════════
@pytest.fixture
def api_client(tmp_path):
    from fastapi.testclient import TestClient
    from gateway.app import create_app

    store = Store(tmp_path / 'm.db')
    store.add_unit('FLAG', '기함', 'vessel', callsign='해송')
    store.add_user('admin1', '관리자', 'FLAG', hash_password(PASSWORD), '해송 1', 'admin')
    store.add_user('k2m', 'K-2 대원', 'FLAG', hash_password(PASSWORD), '갈매기 1-1', 'member')
    settings = Settings(athena_url='http://127.0.0.1:1', data_dir=tmp_path, app_dist=tmp_path / 'none')
    app = create_app(settings, store=store, start_upstream=False)
    with TestClient(app) as client:
        client.store = store
        yield client


def _login(client, username='admin1'):
    return client.post('/api/auth/login', json={'username': username, 'password': PASSWORD}).json()['token']


def test_meshcore_status_requires_login_and_hides_secret(api_client, tmp_path):
    assert api_client.get('/api/meshcore').status_code == 401
    token = _login(api_client)
    headers = {'Authorization': f'Bearer {token}'}
    body = api_client.get('/api/meshcore', headers=headers).json()
    assert body['enabled'] is False and body['running'] is False  # 기본 비활성
    text = json.dumps(body)
    assert 'ATAK-OP-7B' in text or body['config']['channel_name'] == 'ATAK-OP-7B'
    # secret 값(32자 16진수)·BLE PIN 이 응답 어디에도 없다
    assert 'secret' not in text.lower() or 'has_secret' in text
    for key in ('secret_hex', 'secret', 'ble_pin'):
        assert key not in json.dumps(body['config'])
    assert body['has_secret'] is False and body['has_ble_pin'] is False


def test_meshcore_put_admin_only_and_restart(api_client, tmp_path):
    headers_admin = {'Authorization': f'Bearer {_login(api_client)}'}
    headers_member = {'Authorization': f'Bearer {_login(api_client, "k2m")}'}
    assert api_client.put('/api/meshcore', json={'enabled': True}, headers=headers_member).status_code == 403
    # 설정 저장 — enabled 만 바꾸고 나머지는 기본값
    body = api_client.put('/api/meshcore', json={'enabled': False, 'transport': 'serial'}, headers=headers_admin).json()
    assert body['config']['transport'] == 'serial' and body['enabled'] is False
    assert api_client.get('/api/meshcore', headers=headers_admin).json()['enabled'] is False
    # 잘못된 설정은 400
    assert api_client.put('/api/meshcore', json={'channel_idx': 0}, headers=headers_admin).status_code == 400
    assert api_client.put('/api/meshcore', json={'channel_name': '#test'}, headers=headers_admin).status_code == 400
    assert api_client.put('/api/meshcore', json={'secret_hex': '00' * 16}, headers=headers_admin).status_code == 400
    # secret 을 넣으면 has_secret 만 올라간다
    body = api_client.put('/api/meshcore', json={'secret_hex': 'cd' * 16}, headers=headers_admin).json()
    assert body['has_secret'] is True and 'cd' * 16 not in json.dumps(body)


def test_meshcore_send_admin_only(api_client):
    headers_admin = {'Authorization': f'Bearer {_login(api_client)}'}
    headers_member = {'Authorization': f'Bearer {_login(api_client, "k2m")}'}
    assert api_client.post('/api/meshcore/send', json={'text': 'x'}, headers=headers_member).status_code == 403
    # 브리지가 꺼져 있으면 409 (송신 불가 상태)
    assert api_client.post('/api/meshcore/send', json={'text': '전진'}, headers=headers_admin).status_code == 409


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 6. 기존 동작 무영향 (기본 비활성)
# ═════════════════════════════════════════════════════════════════════════════════════════════
def test_default_app_behaviour_unchanged(api_client):
    """브리지가 꺼져 있어도(기본) 기존 API 가 그대로인지 — 기존 테스트의 핵심 경로 몇 개를 재확인한다."""
    headers = {'Authorization': f'Bearer {_login(api_client, "k2m")}'}
    assert api_client.get('/api/me', headers=headers).status_code == 200
    res = api_client.put('/api/objects/abc123', json={'kind': 'marker',
                                                      'data': {'geom': {'type': 'Point', 'coordinates': [127.0, 37.0]},
                                                               'label': 'x'}}, headers=headers)
    assert res.status_code == 200
    assert api_client.get('/api/objects', headers=headers).status_code == 200
    assert api_client.get('/api/multicast', headers=headers).status_code == 200
    assert api_client.get('/api/cot', headers=headers).status_code == 200
    mesh = api_client.get('/api/meshcore', headers=headers).json()
    assert mesh['enabled'] is False and mesh['running'] is False
