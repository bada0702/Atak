"""지휘소 MeshCore 브리지 — LoRa(음영)와 Atak 게이트웨이(LTE) 사이를 잇는다.

설계서 `reports/atak-meshcore-design-20261230.md` 3.2·4장·6장(PR #12) 구현.

하는 일
  1. `meshcore` PyPI 패키지(meshcore_py)로 Companion 노드에 붙는다 (USB Serial / BLE / TCP).
     패키지는 **선택 의존성**이다 — 설치돼 있지 않아도 이 모듈·게이트웨이·테스트는 그대로 동작한다
     (`MESHCORE_AVAILABLE=False`, 브리지를 켜면 상태에 '패키지 없음' 오류가 남는다).
  2. 수신 `CHANNEL_DATA_RECV(0x1B)` → `meshcore_codec.decode_packet` → `(sender_id, seq)` 중복 제거
     → 기존 게이트웨이 경로로 주입한다:
        · 위치(0x01) → `Positions.update()` (배정된 노드) — 궤적·`pos` 브로드캐스트가 자동으로 따라온다
        · 객체(0x02~0x05) → `store.put_object(id='mesh-<sid>-<seq>')` → `hub.notify()` + `object_changed()`
          (멀티캐스트·CoT·WS 는 기존 배선이 그대로 퍼뜨린다). `data['source'] = 'mesh'` 로 표기한다.
  3. `ACK(0x06)` 자동 회신: 수신 패킷의 `flags.ACK_REQ` 가 서 있으면 `ack_status=1`(팀 전달 완료)을 되돌려
     보낸다(단말의 BRIDGE 모드 승격 트리거). 처리에 실패하면 `ack_status=2` + 사유.
  4. 송신: `object_changed()`/`position_changed()` 로 LTE 쪽 객체·위치를 받아 0x01/0x02/0x03/0x04/0x05 로
     인코드해 **최소 3초 간격 큐**(`min_gap_s`, SOS·ACK 우선)로 내보낸다. `flags.FROM_BRIDGE` 를 세운다.
  5. 안전장치: KR920(920.0~923.0 MHz) 밖 주파수면 **송신 차단**(소프트 가드), 채널 0(공개 채널)·제로키·
     MeshCore 공개 기본키·`#이름` 채널은 설정 단계에서 거부. secret 은 상태·로그·API 응답에 절대 싣지 않는다.

게이트웨이 배선은 `app.py` 의 `create_app()` — `Multicast`/`Cot` 과 같은 모양(생성자 + `start/stop/configure/status/
object_changed/position_changed`)이라 같은 자리에서 같은 방식으로 부른다. 기본값은 **비활성화(enabled=False)** 이고,
그때는 `start()` 가 아무 것도 하지 않아 기존 동작이 100% 그대로다.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from . import meshcore_codec as codec
from .store import Forbidden, StoreError

log = logging.getLogger('gateway.meshcore')

try:  # 선택 의존성 — meshcore_py (requirements-meshcore.txt)
    import meshcore as _meshcore  # type: ignore
    MESHCORE_AVAILABLE = True
except Exception:  # ImportError 뿐 아니라 bleak/pyserial 등 하위 의존성 실패도 여기서 흡수한다
    _meshcore = None
    MESHCORE_AVAILABLE = False

KR920_MIN_MHZ = 920.0
KR920_MAX_MHZ = 923.0
PUBLIC_CHANNEL_KEY_HEX = '8b3387e9c5cdea6ac9e5edbaa115cd72'
PUBLIC_CHANNEL_KEY = bytes.fromhex(PUBLIC_CHANNEL_KEY_HEX)
SECRET_BYTES = 16
BRIDGE_SENDER_ID = 0          # 0 = 지휘소 브리지
UNASSIGNED_SENDER_ID = 0xFFFF  # 미배정(표시 전용)
MAX_TX_QUEUE = 64
SECRET_FILE_MODE = 0o600

# 송신 우선순위 (작을수록 먼저)
PRIORITY_ACK = 0
PRIORITY_SOS = 0
PRIORITY_OBJECT = 1
PRIORITY_POSITION = 2
PRIORITY_TEXT = 3

# 브리지가 mesh 로 내보내는 객체 종류 (설계 4.6 의 허용 목록과 같다)
OBJECT_MESH_KINDS = ('sos', 'marker', 'contact', 'msg', 'request')

DEFAULTS = {
    'enabled': False,
    'transport': 'serial',           # serial | ble | tcp
    'serial_port': '',               # COM3, /dev/ttyUSB0
    'baud': 115200,
    'ble_address': '',
    'ble_pin': '',
    'tcp_host': '',
    'tcp_port': 5000,
    'channel_idx': 1,                # 0 = 공개 채널 (금지)
    'channel_name': 'ATAK-OP-7B',
    'data_type': codec.DATA_TYPE_DEV,
    'min_gap_s': 3.0,
    'node_name': 'ATK-HQ',
    'nodes': {},                     # {"10": "<user_id>"} — 노드 번호 → 게이트웨이 사용자
}
TRANSPORTS = ('serial', 'ble', 'tcp')


class MeshCoreConfigError(ValueError):
    """설정·secret 검사 실패 (HTTP 400 으로 이어진다)."""


class MeshCoreUnavailable(RuntimeError):
    """브리지가 꺼져 있거나 연결·대역 상태 때문에 지금 보낼 수 없다 (HTTP 409)."""


# ── 설정·secret 검사 ─────────────────────────────────────────────────────────────────────────
def is_kr920_band(freq_mhz) -> bool:
    """국내 920~923 MHz 대역인가 (설계 5.4 소프트 가드). 값이 없으면 False."""
    try:
        freq = float(freq_mhz)
    except (TypeError, ValueError):
        return False
    if freq != freq:  # NaN
        return False
    return KR920_MIN_MHZ <= freq <= KR920_MAX_MHZ


def validate_secret(secret: bytes) -> bytes:
    """16바이트 채널 secret 만 허용한다. 제로키·공개 기본키는 거부 (설계 5.4)."""
    raw = bytes(secret or b'')
    if len(raw) != SECRET_BYTES:
        raise MeshCoreConfigError(f'채널 secret 은 {SECRET_BYTES}바이트여야 합니다')
    if not any(raw):
        raise MeshCoreConfigError('전부 0인 secret 은 공개 채널과 같아 쓸 수 없습니다')
    if raw == PUBLIC_CHANNEL_KEY:
        raise MeshCoreConfigError('MeshCore 공개 기본키는 쓸 수 없습니다')
    return raw


def secret_from_hex(text: str) -> bytes:
    """`a1b2…` 32자 16진수 → 16바이트. 값은 오류 메시지에도 싣지 않는다."""
    cleaned = (text or '').strip().lower().replace(' ', '')
    if len(cleaned) != SECRET_BYTES * 2:
        raise MeshCoreConfigError(f'secret 은 16진수 {SECRET_BYTES * 2}자여야 합니다')
    try:
        raw = bytes.fromhex(cleaned)
    except ValueError as e:
        raise MeshCoreConfigError('secret 이 16진수가 아닙니다') from e
    return validate_secret(raw)


def validate_config(raw: dict) -> dict:
    """설정 검사. 빠진 값은 기본값. 잘못된 값은 MeshCoreConfigError."""
    body = {k: v for k, v in (raw or {}).items() if k in DEFAULTS}
    cfg = {**DEFAULTS, **body}
    if cfg['transport'] not in TRANSPORTS:
        raise MeshCoreConfigError(f"연결 방식은 {'/'.join(TRANSPORTS)} 중 하나입니다")
    try:
        channel_idx = int(cfg['channel_idx'])
    except (TypeError, ValueError) as e:
        raise MeshCoreConfigError('채널 번호는 숫자여야 합니다') from e
    if channel_idx == 0:
        raise MeshCoreConfigError('채널 0은 공개 채널입니다 — 작전 채널(1 이상)을 쓰세요')
    if not 1 <= channel_idx <= 255:
        raise MeshCoreConfigError('채널 번호는 1~255 사이여야 합니다')
    try:
        data_type = int(cfg['data_type'])
    except (TypeError, ValueError) as e:
        raise MeshCoreConfigError('data_type 은 숫자여야 합니다') from e
    if not codec.DATA_TYPE_MIN <= data_type <= 0xFFFF:
        raise MeshCoreConfigError('data_type 은 0x0001~0xFFFF 여야 합니다 (0x0000 금지)')
    try:
        min_gap = float(cfg['min_gap_s'])
    except (TypeError, ValueError) as e:
        raise MeshCoreConfigError('송신 간격은 숫자여야 합니다') from e
    if not 0.5 <= min_gap <= 60:
        raise MeshCoreConfigError('송신 간격은 0.5~60초 사이여야 합니다')
    name = str(cfg['channel_name'] or '').strip()
    if not name:
        raise MeshCoreConfigError('채널 이름이 필요합니다')
    if name.startswith('#'):
        raise MeshCoreConfigError('#이름 채널은 이름만으로 키를 유도할 수 있어 쓸 수 없습니다')
    if len(name.encode('utf-8')) > 32:
        raise MeshCoreConfigError('채널 이름은 UTF-8 32바이트 이내여야 합니다')
    nodes_raw = cfg['nodes'] or {}
    if not isinstance(nodes_raw, dict):
        raise MeshCoreConfigError('nodes 는 {"노드번호": "사용자 id"} 형식이어야 합니다')
    nodes: dict[str, str] = {}
    for key, value in nodes_raw.items():
        try:
            sid = int(str(key).strip())
        except (TypeError, ValueError) as e:
            raise MeshCoreConfigError(f'노드 번호가 숫자가 아닙니다: {key}') from e
        if not 1 <= sid <= 0xFFFE:  # 0 = 브리지, 0xFFFF = 미배정
            raise MeshCoreConfigError(f'노드 번호는 1~65534 사이여야 합니다: {sid}')
        uid = str(value or '').strip()
        if not uid:
            raise MeshCoreConfigError(f'노드 {sid} 에 사용자 id 가 없습니다')
        nodes[str(sid)] = uid
    try:
        baud = int(cfg['baud'])
        tcp_port = int(cfg['tcp_port'])
    except (TypeError, ValueError) as e:
        raise MeshCoreConfigError('baud·tcp_port 는 숫자여야 합니다') from e
    if not 1200 <= baud <= 1_000_000:
        raise MeshCoreConfigError('baud 는 1200~1000000 사이여야 합니다')
    if not 1 <= tcp_port <= 65535:
        raise MeshCoreConfigError('TCP 포트는 1~65535 사이여야 합니다')
    return {
        'enabled': bool(cfg['enabled']), 'transport': cfg['transport'],
        'serial_port': str(cfg['serial_port'] or '').strip(), 'baud': baud,
        'ble_address': str(cfg['ble_address'] or '').strip(), 'ble_pin': str(cfg['ble_pin'] or '').strip(),
        'tcp_host': str(cfg['tcp_host'] or '').strip(), 'tcp_port': tcp_port,
        'channel_idx': channel_idx, 'channel_name': name, 'data_type': data_type,
        'min_gap_s': min_gap, 'node_name': str(cfg['node_name'] or 'ATK-HQ')[:32], 'nodes': nodes,
    }


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


# ── 연결 계층 (meshcore_py / 모의 링크) ──────────────────────────────────────────────────────
class MeshCoreLink:
    """브리지가 쓰는 연결 인터페이스. 실제 구현은 `MeshCorePyLink`, 시험은 `MockLink`."""

    async def open(self) -> dict:  # pragma: no cover - 인터페이스
        """노드에 붙고 노드 정보(radio_freq_mhz, radio_bw_khz, radio_sf, radio_cr, name, battery_mv …)를 돌려준다."""
        raise NotImplementedError

    async def close(self) -> None:  # pragma: no cover - 인터페이스
        raise NotImplementedError

    async def send_channel_data(self, payload: bytes) -> None:  # pragma: no cover - 인터페이스
        raise NotImplementedError

    async def ensure_channel(self, channel_idx: int, name: str, secret: bytes | None) -> dict:  # pragma: no cover
        """노드의 채널 슬롯을 확인하고, 비어 있거나 다르면 secret 으로 주입한다."""
        raise NotImplementedError

    def set_receive_handler(self, handler) -> None:  # pragma: no cover - 인터페이스
        raise NotImplementedError


class MeshCorePyLink(MeshCoreLink):
    """`meshcore` (meshcore_py 2.3.x) 래퍼 — Serial / BLE / TCP.

    수신은 `EventType.CHANNEL_DATA_RECV` 구독 + (0x83 푸시 시) `0x0A GET_MESSAGE` 폴링으로 meshcore_py 가
    이미 처리한다(`reader.py` 0x1B 파서). 우리는 이벤트를 브리지 dict 모양으로 바꿔 넘기기만 한다.
    """

    def __init__(self, config: dict):
        self.config = config
        self.mc = None
        self.subscription = None
        self.node: dict = {}
        self._handler = None

    async def open(self) -> dict:
        if not MESHCORE_AVAILABLE:
            raise RuntimeError('meshcore 패키지가 설치되지 않았습니다 (pip install -r requirements-meshcore.txt)')
        cfg = self.config
        if cfg['transport'] == 'serial':
            if not cfg['serial_port']:
                raise RuntimeError('MESHCORE_PORT(시리얼 포트)가 설정되지 않았습니다')
            self.mc = await _meshcore.MeshCore.create_serial(cfg['serial_port'], cfg['baud'], auto_reconnect=True)
        elif cfg['transport'] == 'ble':
            if not cfg['ble_address']:
                raise RuntimeError('MESHCORE_BLE_ADDRESS 가 설정되지 않았습니다')
            self.mc = await _meshcore.MeshCore.create_ble(cfg['ble_address'], pin=cfg['ble_pin'] or None,
                                                          auto_reconnect=True)
        else:
            if not cfg['tcp_host']:
                raise RuntimeError('MESHCORE_HOST 가 설정되지 않았습니다')
            self.mc = await _meshcore.MeshCore.create_tcp(cfg['tcp_host'], cfg['tcp_port'], auto_reconnect=True)
        if self.mc is None:
            raise RuntimeError('Companion 노드가 응답하지 않습니다 (연결 실패)')
        info = dict(getattr(self.mc, 'self_info', {}) or {})
        self.node = {
            'name': info.get('name'),
            'radio_freq_mhz': info.get('radio_freq'),
            'radio_bw_khz': info.get('radio_bw'),
            'radio_sf': info.get('radio_sf'),
            'radio_cr': info.get('radio_cr'),
            'tx_power': info.get('tx_power'),
        }
        if getattr(self.mc, 'commands', None) is not None:
            try:
                await self.mc.commands.set_name(cfg['node_name'])  # 노드 이름(실패해도 계속)
            except Exception as e:  # 이름은 편의 기능이다
                log.info('MeshCore 노드 이름 설정 실패: %s', e)
            try:
                battery = await self.mc.commands.get_bat()
                if battery is not None and getattr(battery, 'payload', None):
                    self.node['battery_mv'] = battery.payload.get('level')
            except Exception as e:
                log.info('MeshCore 배터리 조회 실패: %s', e)
        if hasattr(self.mc, 'subscribe'):
            self.subscription = self.mc.subscribe(_meshcore.EventType.CHANNEL_DATA_RECV, self._on_event)
        if hasattr(self.mc, 'start_auto_message_fetching'):
            try:
                await self.mc.start_auto_message_fetching()  # 0x83 → 0x0A 폴링
            except Exception as e:
                log.warning('MeshCore 수신 폴링 시작 실패: %s', e)
        return dict(self.node)

    async def _on_event(self, event) -> None:
        payload = event.payload or {}
        try:
            data = bytes.fromhex(payload.get('payload') or '')
        except ValueError:
            data = b''
        recv = {
            'payload': data,
            'snr_x4': int(round(float(payload.get('SNR') or 0) * 4)),
            'channel_idx': int(payload.get('channel_idx') or 0),
            'path_len': int(payload.get('path_len') or 0),
            'data_type': int(payload.get('data_type') or 0),
        }
        handler = self._handler
        if handler is None:
            return
        result = handler(recv)
        if asyncio.iscoroutine(result):
            await result

    async def send_channel_data(self, payload: bytes) -> None:
        if self.mc is None:
            raise RuntimeError('노드에 연결되어 있지 않습니다')
        event = await self.mc.commands.send_channel_data(self.config['channel_idx'], self.config['data_type'], payload)
        _raise_on_error(event)

    async def ensure_channel(self, channel_idx: int, name: str, secret: bytes | None) -> dict:
        if self.mc is None:
            raise RuntimeError('노드에 연결되어 있지 않습니다')
        current = None
        try:
            event = await self.mc.commands.get_channel(channel_idx)
            if event is not None and getattr(event, 'payload', None):
                current = event.payload.get('channel_name')
        except Exception as e:
            log.info('MeshCore 채널 조회 실패: %s', e)
        if current == name:
            return {'ok': True, 'name': name, 'injected': False, 'channel_idx': channel_idx}
        if secret is None:
            return {'ok': False, 'name': current or '', 'injected': False, 'channel_idx': channel_idx,
                    'reason': 'secret_missing'}
        event = await self.mc.commands.set_channel(channel_idx, name, secret)
        _raise_on_error(event)
        return {'ok': True, 'name': name, 'injected': True, 'channel_idx': channel_idx}

    def set_receive_handler(self, handler) -> None:
        self._handler = handler

    async def close(self) -> None:
        mc, self.mc = self.mc, None
        if mc is None:
            return
        try:
            if self.subscription is not None and hasattr(mc, 'unsubscribe'):
                mc.unsubscribe(self.subscription)
        except Exception:
            pass
        self.subscription = None
        try:
            await mc.disconnect()
        except Exception as e:  # 끊김 오류는 브리지 정지에 영향을 주지 않는다
            log.info('MeshCore 연결 해제 중 오류: %s', e)


def _raise_on_error(event) -> None:
    """meshcore_py 의 PACKET_ERROR(0x01) 응답을 예외로."""
    if event is None:
        raise RuntimeError('노드 응답 없음')
    kind = str(getattr(event, 'type', '')).upper()
    if 'ERROR' in kind:
        payload = getattr(event, 'payload', {}) or {}
        code = payload.get('code') if isinstance(payload, dict) else payload
        raise RuntimeError(f'노드가 오류를 돌려줬습니다: {code}')


class MockLink(MeshCoreLink):
    """모의 Companion 노드 — 실장비·meshcore 패키지 없이 브리지 로직을 시험한다."""

    def __init__(self, *, radio_freq_mhz: float | None = 922.1, channel_name: str = 'ATAK-OP-7B',
                 battery_mv: int = 4000, fail_open: bool = False, fail_send: bool = False,
                 channel_present: bool = False):
        self.radio_freq_mhz = radio_freq_mhz
        self.channel_name = channel_name
        self.battery_mv = battery_mv
        self.fail_open = fail_open
        self.fail_send = fail_send
        self.channel_present = channel_present
        self.opened = False
        self.sent: list[bytes] = []
        self.channel_calls: list[dict] = []
        self._handler = None

    def node_info(self) -> dict:
        return {'name': 'ATK-01', 'radio_freq_mhz': self.radio_freq_mhz, 'radio_bw_khz': 125,
                'radio_sf': 9, 'radio_cr': 5, 'battery_mv': self.battery_mv}

    async def open(self) -> dict:
        if self.fail_open:
            raise RuntimeError('노드 없음(모의)')
        self.opened = True
        return self.node_info()

    async def close(self) -> None:
        self.opened = False

    async def send_channel_data(self, payload: bytes) -> None:
        if self.fail_send:
            raise RuntimeError('송신 실패(모의)')
        if not self.opened:
            raise RuntimeError('노드에 연결되어 있지 않습니다')
        self.sent.append(bytes(payload))

    async def ensure_channel(self, channel_idx: int, name: str, secret: bytes | None) -> dict:
        self.channel_calls.append({'channel_idx': channel_idx, 'name': name, 'has_secret': secret is not None,
                                    'secret_ok': bool(secret) and len(secret or b'') == SECRET_BYTES})
        if self.channel_present:
            self.channel_name = name
            return {'ok': True, 'name': name, 'injected': False, 'channel_idx': channel_idx}
        if secret is None:
            return {'ok': False, 'name': self.channel_name, 'injected': False, 'channel_idx': channel_idx,
                    'reason': 'secret_missing'}
        self.channel_present = True
        self.channel_name = name
        return {'ok': True, 'name': name, 'injected': True, 'channel_idx': channel_idx}

    def set_receive_handler(self, handler) -> None:
        self._handler = handler

    def inject(self, recv: dict):
        """수신 프레임을 브리지에 넣는다 (테스트·모의 벤치)."""
        if self._handler is None:
            return None
        return self._handler(recv)


@dataclass(slots=True)
class _Queued:
    payload: bytes
    priority: int
    key: str | None = None


# ── 브리지 ───────────────────────────────────────────────────────────────────────────────────
class MeshCoreBridge:
    """지휘소 MeshCore 브리지. `Multicast`/`Cot` 과 같은 모양으로 게이트웨이에 붙는다."""

    def __init__(self, path: Path, *, store=None, positions=None, hub=None, on_object=None,
                 settings=None, secret_path: Path | None = None, link_factory=None, clock=time.time):
        self.path = Path(path)
        self.store = store
        self.positions = positions
        self.hub = hub
        self.on_object = on_object
        self.settings = settings
        self.secret_path = Path(secret_path) if secret_path else self.path.parent / 'meshcore_secret.hex'
        self._link_factory = link_factory
        self._clock = clock
        self.link: MeshCoreLink | None = None
        self.node: dict = {}
        self.secret: bytes | None = None
        self.config = self._load()
        self.secret = self._load_secret()
        self.channel_name: str | None = None
        self.channel_ok = False
        self.channel_injected = False
        self.connected = False
        self.band_ok = False
        self.error: str | None = None
        self.warning: str | None = None
        self.rx_count = self.tx_count = self.dropped = self.dup_count = 0
        self.crc_err_count = self.bad_count = self.ignored_count = self.reject_count = 0
        self.ack_sent = self.ack_rx = self.tx_fail = self.encode_err = self.self_echo = 0
        self.last_rx_at: float | None = None
        self.last_tx_at: float | None = None
        self.node_status: dict[str, dict] = {}  # sender_id → 마지막 하트비트
        self.acks: dict[str, dict] = {}         # "sender:seq" → ack 내용 (최근 64)
        self.dedup = codec.DuplicateFilter()
        self._queue: list[_Queued] = []
        self._tx_task: asyncio.Task | None = None
        self._seq = 0
        self._own_user_cache: dict[str, dict | None] = {}

    # ── 설정 ──
    def _settings_defaults(self) -> dict:
        """설정 객체(config.Settings)의 MESHCORE_* 환경변수 값을 기본값으로 쓴다."""
        s = self.settings
        if s is None:
            return {}
        mapping = {
            'enabled': 'meshcore_enabled', 'transport': 'meshcore_transport',
            'serial_port': 'meshcore_port', 'baud': 'meshcore_baud',
            'ble_address': 'meshcore_ble_address', 'ble_pin': 'meshcore_ble_pin',
            'tcp_host': 'meshcore_host', 'tcp_port': 'meshcore_tcp_port',
            'channel_idx': 'meshcore_channel', 'channel_name': 'meshcore_channel_name',
            'data_type': 'meshcore_data_type', 'min_gap_s': 'meshcore_min_gap_s',
            'node_name': 'meshcore_node_name',
        }
        out = {}
        for key, attr in mapping.items():
            if not hasattr(s, attr):
                continue
            value = getattr(s, attr)
            if value is None or value == '':
                continue
            out[key] = value
        return out

    def _load(self) -> dict:
        raw = {**DEFAULTS, **self._settings_defaults()}
        try:
            saved = json.loads(self.path.read_text(encoding='utf-8'))
            if isinstance(saved, dict):
                raw.update({k: v for k, v in saved.items() if k in DEFAULTS})
        except FileNotFoundError:
            pass
        except (ValueError, OSError) as e:
            log.warning('MeshCore 설정을 읽지 못해 기본값을 씁니다: %s', e)
        try:
            return validate_config(raw)
        except MeshCoreConfigError as e:
            log.warning('MeshCore 설정이 올바르지 않아 기본값으로 시작합니다: %s', e)
            return {**DEFAULTS, 'enabled': bool(raw.get('enabled')),
                    'transport': raw['transport'] if raw.get('transport') in TRANSPORTS else 'serial'}

    def _load_secret(self) -> bytes | None:
        """secret 은 설정 파일·환경변수 응답에 싣지 않고 파일(`data/meshcore_secret.hex`, 0600)에서 읽는다."""
        text = ''
        try:
            if self.secret_path.is_file():
                text = self.secret_path.read_text(encoding='utf-8')
        except OSError as e:
            log.warning('MeshCore secret 파일을 읽지 못했습니다: %s', e)
        if not text.strip():
            text = str(getattr(self.settings, 'meshcore_secret_hex', '') or '') if self.settings else ''
        if not text.strip():
            text = os.environ.get('MESHCORE_SECRET_HEX', '')
        if not text.strip():
            return None
        try:
            return secret_from_hex(text)
        except MeshCoreConfigError as e:
            log.warning('MeshCore secret 이 올바르지 않아 무시합니다: %s', e)
            return None

    def set_secret(self, text: str) -> bytes:
        """관리자가 넣은 secret 을 검사해 0600 파일로 저장한다 (값은 어디에도 남기지 않는다)."""
        secret = secret_from_hex(text)
        self.secret_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.secret_path.with_name(self.secret_path.name + '.tmp')
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, SECRET_FILE_MODE)
        with os.fdopen(fd, 'w', encoding='utf-8') as fh:
            fh.write(secret.hex() + '\n')
        os.chmod(tmp, SECRET_FILE_MODE)
        tmp.replace(self.secret_path)
        self.secret = secret
        return secret

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(self.path.name + '.tmp')
        tmp.write_text(json.dumps(self.config, ensure_ascii=False, indent=2), encoding='utf-8')
        tmp.replace(self.path)

    async def configure(self, raw: dict) -> dict:
        """설정 저장 후 재시작 (`/api/meshcore` PUT, 관리자). `secret_hex` 는 파일로만 저장한다."""
        body = dict(raw or {})
        secret_hex = body.pop('secret_hex', None)
        if isinstance(body.get('nodes'), list):  # [{sid, user_id}] 형식도 받아 준다
            body['nodes'] = {str(n.get('sender_id', n.get('sid'))): n.get('user_id') for n in body['nodes']}
        cfg = validate_config({**self.config, **{k: v for k, v in body.items() if k in DEFAULTS}})
        if secret_hex is not None and str(secret_hex).strip():
            self.set_secret(str(secret_hex))
        self.config = cfg
        self._own_user_cache.clear()
        self._save()
        await self.start()
        return self.status()

    # ── 상태 ──
    def status(self) -> dict:
        now = self._clock()
        cfg = {k: (dict(v) if isinstance(v, dict) else v) for k, v in self.config.items()}
        cfg.pop('secret_hex', None)  # 방어: 어떤 경로로도 secret 이 응답에 실리지 않게
        has_ble_pin = bool(cfg.pop('ble_pin', ''))
        data_type_hex = f'0x{cfg["data_type"]:04X}'
        return {
            'config': cfg, 'enabled': cfg['enabled'], 'running': self.running,
            'connected': self.connected, 'transport': cfg['transport'],
            'channel_idx': cfg['channel_idx'], 'channel_name': self.channel_name or cfg['channel_name'],
            'channel_ok': self.channel_ok, 'channel_injected': self.channel_injected,
            'data_type': cfg['data_type'], 'data_type_hex': data_type_hex,
            'has_secret': self.secret is not None, 'has_ble_pin': has_ble_pin,
            'band_ok': self.band_ok, 'node': dict(self.node), 'warning': self.warning, 'error': self.error,
            'package_available': MESHCORE_AVAILABLE,
            'rx': self.rx_count, 'tx': self.tx_count, 'queued': len(self._queue), 'dropped': self.dropped,
            'duplicate': self.dup_count, 'crc_err': self.crc_err_count, 'bad': self.bad_count,
            'ignored': self.ignored_count, 'rejected': self.reject_count, 'self_echo': self.self_echo,
            'ack_sent': self.ack_sent, 'ack_rx': self.ack_rx, 'tx_fail': self.tx_fail,
            'encode_err': self.encode_err,
            'last_rx_at': _iso(self.last_rx_at), 'last_tx_at': _iso(self.last_tx_at),
            'last_rx_age_s': round(now - self.last_rx_at, 1) if self.last_rx_at else None,
            'nodes': {sid: dict(info) for sid, info in self.node_status.items()},
            'acks': {k: dict(v) for k, v in list(self.acks.items())[-16:]},
        }

    @property
    def running(self) -> bool:
        return self._tx_task is not None and not self._tx_task.done()

    def _tx_ready(self) -> bool:
        return bool(self.config['enabled'] and self.link is not None and self.connected and self.band_ok)

    # ── 시작·정지 ──
    def _make_link(self) -> MeshCoreLink:
        if self._link_factory is not None:
            return self._link_factory(self.config)
        return MeshCorePyLink(self.config)

    async def start(self) -> None:
        """브리지 시작. **꺼져 있으면 아무 것도 하지 않는다** (기존 동작 100% 무변경)."""
        self.stop()
        self.error = None
        self.warning = None
        self.channel_ok = False
        self.channel_injected = False
        if not self.config['enabled']:
            return
        try:
            link = self._make_link()
        except Exception as e:
            self.error = f'연결 계층 생성 실패: {e}'
            log.warning('MeshCore 브리지: %s', self.error)
            return
        try:
            info = await link.open()
        except Exception as e:
            self.error = f'노드 연결 실패: {e}'
            log.warning('MeshCore 브리지: %s', self.error)
            try:
                await link.close()
            except Exception:
                pass
            return
        self.link = link
        self.connected = True
        self.node = dict(info or {})
        self._own_user_cache.clear()
        self.band_ok = is_kr920_band(self.node.get('radio_freq_mhz'))
        if not self.band_ok:
            freq = self.node.get('radio_freq_mhz')
            self.warning = (f'노드 주파수가 {freq} MHz 입니다 — KR920(920.0~923.0 MHz) 밖이면 송신할 수 없습니다. '
                            '펌웨어 라디오 설정을 확인하세요 (송신 차단 중)')
            log.warning('MeshCore 브리지: %s', self.warning)
        try:
            result = await link.ensure_channel(self.config['channel_idx'], self.config['channel_name'], self.secret)
            self.channel_name = result.get('name') or self.config['channel_name']
            self.channel_ok = bool(result.get('ok', True))
            self.channel_injected = bool(result.get('injected'))
            if not self.channel_ok and not self.warning:
                self.warning = ('노드 채널 슬롯이 비어 있고 secret 이 없어 주입하지 못했습니다 — '
                                'MESHCORE_SECRET_HEX 또는 data/meshcore_secret.hex 를 넣으세요')
        except Exception as e:
            self.channel_ok = False
            self.warning = f'채널 설정 확인 실패: {e}'
            log.warning('MeshCore 브리지: %s', self.warning)
        link.set_receive_handler(self._on_recv)
        self._tx_task = asyncio.create_task(self._tx_loop())
        log.info('MeshCore 브리지 시작: %s 채널 %s, %.3f MHz, 대역 %s',
                 self.config['transport'], self.channel_name, float(self.node.get('radio_freq_mhz') or 0),
                 '정상' if self.band_ok else '밖(송신 차단)')

    def stop(self) -> None:
        if self._tx_task is not None:
            self._tx_task.cancel()
            self._tx_task = None
        link, self.link = self.link, None
        self.connected = False
        self._queue.clear()
        if link is not None:
            try:
                asyncio.get_running_loop().create_task(link.close())
            except RuntimeError:  # 이벤트 루프 밖(테스트 정리 등)이면 그냥 둔다
                pass

    # ── 송신 ──
    def _next_seq(self) -> int:
        self._seq = (self._seq % 0xFFFF) + 1
        return self._seq

    async def _tx_loop(self) -> None:
        while True:
            await asyncio.sleep(0.1)
            try:
                if not self._queue:
                    continue
                if self.last_tx_at is not None and self._clock() - self.last_tx_at < self.config['min_gap_s']:
                    continue  # 송신 간 최소 간격 (LoRa airtime·duty 예산)
                await self.send_pending()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception('MeshCore 송신 루프 오류')

    async def _transmit(self, payload: bytes) -> bool:
        if not self._tx_ready():
            self.dropped += 1
            return False
        try:
            await self.link.send_channel_data(payload)
        except Exception as e:
            self.tx_fail += 1
            self.error = f'송신 실패: {e}'
            log.warning('MeshCore 브리지: %s', self.error)
            return False
        self.tx_count += 1
        self.last_tx_at = self._clock()
        return True

    def _enqueue(self, payload: bytes, priority: int, key: str | None = None, replace: bool = False) -> bool:
        if not self._tx_ready():
            self.dropped += 1
            return False
        if replace and key is not None:
            self._queue = [q for q in self._queue if q.key != key]
        if len(self._queue) >= MAX_TX_QUEUE:
            worst = max(range(len(self._queue)), key=lambda i: (self._queue[i].priority, i))
            if self._queue[worst].priority <= priority:
                self.dropped += 1
                return False
            self._queue.pop(worst)
            self.dropped += 1
        self._queue.append(_Queued(payload=payload, priority=priority, key=key))
        return True

    async def send_pending(self) -> bool:
        """큐에서 우선순위가 가장 높은 하나를 꺼내 보낸다 (테스트·도구용 공개 메서드)."""
        if not self._queue:
            return False
        index = min(range(len(self._queue)), key=lambda i: (self._queue[i].priority, i))
        item = self._queue.pop(index)
        return await self._transmit(item.payload)

    def send_text(self, text: str) -> dict:
        """단문 전술 텍스트(0x05)를 mesh 로 내보낸다 (`POST /api/meshcore/send`)."""
        body = (text or '').strip()
        if not body:
            raise MeshCoreConfigError('보낼 내용이 없습니다')
        if len(body.encode('utf-8')) > 120:
            raise MeshCoreConfigError('단문은 UTF-8 120바이트(한글 약 40자)까지입니다')
        if not self._tx_ready():
            raise MeshCoreUnavailable('MeshCore 브리지가 켜져 있지 않거나 연결·대역 상태가 아닙니다')
        payload = codec.encode_packet({'kind': 'text', 'text': body, 'pos': None},
                                      sender_id=BRIDGE_SENDER_ID, seq=self._next_seq(),
                                      flags=codec.FLAGS_FROM_BRIDGE)
        queued = self._enqueue(payload, PRIORITY_TEXT)
        if not queued:
            raise MeshCoreUnavailable('송신 큐가 가득 찼습니다')
        return {'queued': True, 'queued_count': len(self._queue)}

    # ── LTE → mesh (기존 object_changed/position_changed 배선에 끼어든다) ──
    def object_changed(self, obj: dict) -> None:
        if not self.config['enabled'] or not self._tx_ready():
            return
        if obj.get('deleted') or obj.get('scope') != 'all':
            return
        oid = str(obj.get('id') or '')
        data = obj.get('data') or {}
        if oid.startswith('mesh-') or data.get('source') == 'mesh':
            return  # mesh 로 들어온 객체를 되돌려 보내지 않는다 (되먹임 방지)
        if obj.get('kind') not in OBJECT_MESH_KINDS:
            return
        try:
            built = packet_from_object(obj)
        except codec.CodecError as e:
            self.encode_err += 1
            log.info('MeshCore 인코드 불가 (%s): %s', oid, e)
            return
        if built is None:
            return
        packet, priority = built
        try:
            payload = codec.encode_packet(packet, sender_id=BRIDGE_SENDER_ID, seq=self._next_seq(),
                                          flags=codec.FLAGS_FROM_BRIDGE)
        except codec.CodecError as e:
            self.encode_err += 1
            log.info('MeshCore 인코드 불가 (%s): %s', oid, e)
            return
        self._enqueue(payload, priority, key=f'obj:{oid}', replace=True)

    def position_changed(self, pos: dict) -> None:
        if not self.config['enabled'] or not self._tx_ready():
            return
        try:
            packet = packet_from_position(pos)
            payload = codec.encode_packet(packet, sender_id=BRIDGE_SENDER_ID, seq=self._next_seq(),
                                          flags=codec.FLAGS_FROM_BRIDGE)
        except codec.CodecError as e:
            self.encode_err += 1
            log.info('MeshCore 위치 인코드 불가 (%s): %s', pos.get('user_id'), e)
            return
        # 위치는 최신 하나만 큐에 둔다 (drop-oldest)
        self._enqueue(payload, PRIORITY_POSITION, key=f'pos:{pos.get("user_id")}', replace=True)

    # ── 수신 ──
    def _on_recv(self, recv: dict) -> None:
        """연결 계층(스레드·이벤트 루프)에서 오는 콜백 → 비동기 처리로 넘긴다."""
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            asyncio.run(self.handle_recv(recv))
            return
        loop.create_task(self._handle_safely(recv))

    async def _handle_safely(self, recv: dict) -> None:
        try:
            await self.handle_recv(recv)
        except Exception:
            log.exception('MeshCore 수신 처리 오류')

    async def handle_recv(self, recv: dict) -> dict:
        """0x1B 한 건 처리. 반환은 {'ok': bool, 'reason': str} (테스트·통계용)."""
        if not self.config['enabled']:
            return {'ok': False, 'reason': 'disabled'}  # 꺼져 있으면 아무 것도 주입하지 않는다
        now = self._clock()
        self.rx_count += 1
        self.last_rx_at = now
        cfg = self.config
        if int(recv.get('channel_idx', -1)) != cfg['channel_idx']:
            self.ignored_count += 1
            return {'ok': False, 'reason': 'channel'}
        if int(recv.get('data_type', 0)) != cfg['data_type']:
            self.ignored_count += 1
            return {'ok': False, 'reason': 'data_type'}
        payload = bytes(recv.get('payload') or b'')
        try:
            frame = codec.decode_packet(payload, now_ms=now * 1000)
        except codec.CodecError as e:
            self.bad_count += 1
            if e.code == 'crc':
                self.crc_err_count += 1
            return {'ok': False, 'reason': f'codec:{e.code}'}
        header = frame.header
        if header.sender_id == BRIDGE_SENDER_ID:
            self.self_echo += 1
            return {'ok': False, 'reason': 'self'}
        if self.dedup.is_duplicate(header.sender_id, header.seq, now):
            self.dup_count += 1
            if header.flags & codec.FLAGS_ACK_REQ:
                await self._send_ack(header, 1, '')  # 이미 전달된 패킷 — ACK 는 다시 보낸다
            return {'ok': False, 'reason': 'duplicate'}
        try:
            changed = self._apply(frame, recv)
        except (StoreError, Forbidden) as e:
            self.reject_count += 1
            log.info('MeshCore 패킷 거부 (%s #%s): %s', header.sender_id, header.seq, e)
            if header.flags & codec.FLAGS_ACK_REQ:
                await self._send_ack(header, 2, _reject_reason(e))
            return {'ok': False, 'reason': 'rejected'}
        if header.flags & codec.FLAGS_ACK_REQ:
            await self._send_ack(header, 1, '')  # 지휘소 저장·브로드캐스트 완료 = 팀 전달
        return {'ok': True, 'reason': 'applied', 'changed': changed}

    async def _send_ack(self, header, status: int, reason: str) -> None:
        if not self._tx_ready():
            return
        try:
            payload = codec.encode_packet(
                {'kind': 'ack', 'ack_status': status, 'ack_seq': header.seq, 'ack_sender': header.sender_id,
                 'reason': reason},
                sender_id=BRIDGE_SENDER_ID, seq=self._next_seq(), flags=0)
        except codec.CodecError as e:
            self.encode_err += 1
            log.info('MeshCore ACK 인코드 불가: %s', e)
            return
        if await self._transmit(payload):  # ACK 은 최소 간격을 기다리지 않는다
            self.ack_sent += 1

    def _apply(self, frame: codec.DecodedFrame, recv: dict) -> bool:
        """디코드된 패킷을 게이트웨이 데이터로 주입한다. 실패는 StoreError/Forbidden."""
        header, packet = frame.header, frame.packet
        meta = {'sender_id': header.sender_id, 'seq': header.seq, 'flags': header.flags,
                'snr_db': recv.get('snr_db', int(recv.get('snr_x4', 0)) / 4),
                'hops': recv.get('hops', 0), 'stale': frame.stale}
        kind = packet['kind']
        if kind == 'heartbeat':
            self.node_status[str(header.sender_id)] = {
                **{k: packet[k] for k in ('battery_pct', 'snr_x4', 'link_mode', 'hops', 'queue_len',
                                          'companion_battery_pct')},
                'at': _now_iso(), 'stale': frame.stale,
            }
            return True
        if kind == 'ack':
            key = f'{packet["ack_sender"]}:{packet["ack_seq"]}'
            self.ack_rx += 1
            self.acks[key] = {'ack_status': packet['ack_status'], 'reason': packet['reason'], 'at': _now_iso()}
            if len(self.acks) > 64:
                self.acks.pop(next(iter(self.acks)))
            return True

        user = self._user_for(header.sender_id)
        if kind == 'pli':
            pos = {'lat': packet['lat'], 'lon': packet['lon'], 'accuracy': packet['accuracy'],
                   'heading': packet['heading'], 'speed': packet['speed'],
                   'symbol': codec.contact_symbol_from_code(packet['symbol']),
                   'state': codec.position_state_from_code(packet['state'])}
            if user is not None and self.positions is not None:
                changed = bool(self.positions.update(user, pos))
                if changed and self.hub is not None:
                    self.hub.notify()
                return changed
            # 미배정 노드: 사용자와 잇지 않고 'mesh-<sid>' 합성 표적으로만 남긴다 (설계 5.2)
            obj_id = f'mesh-{header.sender_id}'
            data = {'geom': {'type': 'Point', 'coordinates': [round(packet['lon'], 6), round(packet['lat'], 6)]},
                    'label': f'MESH {header.sender_id}', 'icon': 'poi', 'source': 'mesh', 'mesh': meta}
            _, changed = self._put_object(obj_id, 'marker', data, user)
            return changed

        actor = user if user is not None else _SYNTHETIC_ACTOR
        obj_id = f'mesh-{header.sender_id}-{header.seq}'
        if kind == 'sos':
            data = {'geom': {'type': 'Point', 'coordinates': [round(packet['lon'], 6), round(packet['lat'], 6)]},
                    'note': packet['text'], 'urgency': codec.SOS_URGENCIES[packet['urgency']],
                    'accuracy': packet['accuracy'], 'source': 'mesh', 'mesh': meta}
            _, changed = self._put_object(obj_id, 'sos', data, actor)
        elif kind == 'marker':
            geom = {'type': 'Point', 'coordinates': [round(packet['lon'], 6), round(packet['lat'], 6)]}
            if packet['obj_class'] == 2:
                data = {'geom': geom, 'label': packet['label'],
                        'affiliation': codec.affiliation_from_code(packet['affiliation']),
                        'symbol': codec.contact_symbol_from_code(packet['symbol']),
                        'confidence': packet['confidence'], 'source': 'mesh', 'mesh': meta}
                _, changed = self._put_object(obj_id, 'contact', data, actor)
            else:
                data = {'geom': geom, 'label': packet['label'],
                        'icon': codec.marker_symbol_from_code(packet['symbol']),
                        'affiliation': codec.affiliation_from_code(packet['affiliation']),
                        'source': 'mesh', 'mesh': meta}
                _, changed = self._put_object(obj_id, 'marker', data, actor)
        elif kind == 'medevac':
            codes = packet['urgency']
            data = {'type': 'medevac',
                    'geom': {'type': 'Point', 'coordinates': [round(packet['lon'], 6), round(packet['lat'], 6)]},
                    'label': f"9-Line {packet['litter'] + packet['ambulatory']}명",
                    'medevac': {
                        'urgency': {code: codes[i] for i, code in enumerate(codec.MEDEVAC_URGENCY_CODES)},
                        'equipment': codec.MEDEVAC_EQUIPMENT_CODES[packet['equipment']],
                        'litter': packet['litter'], 'ambulatory': packet['ambulatory'],
                        'security': codec.MEDEVAC_SECURITY_CODES[packet['security']],
                        'marking': codec.MEDEVAC_MARKING_CODES[packet['marking']],
                        'nationality': (codec.MEDEVAC_NATIONALITY_CODES[packet['nationality']]
                                        if packet['nationality'] < len(codec.MEDEVAC_NATIONALITY_CODES) else '기타'),
                        'remarks': packet['remarks'], 'radio': packet['radio'],
                    },
                    'source': 'mesh', 'mesh': meta}
            _, changed = self._put_object(obj_id, 'request', data, actor)
        elif kind == 'text':
            data = {'channel': 'all', 'text': packet['text'], 'source': 'mesh', 'mesh': meta}
            if packet['pos']:
                data['geom'] = {'type': 'Point',
                                'coordinates': [round(packet['pos']['lon'], 6), round(packet['pos']['lat'], 6)]}
            _, changed = self._put_object(obj_id, 'msg', data, actor)
        else:  # pragma: no cover - 코덱이 모든 kind 를 돌려주므로 도달하지 않는다
            raise StoreError(f'알 수 없는 패킷: {kind}')
        return changed

    def _put_object(self, obj_id: str, kind: str, data: dict, actor: dict | None) -> tuple[dict, bool]:
        if self.store is None:
            return {}, False
        obj, changed = self.store.put_object(actor or _SYNTHETIC_ACTOR, obj_id, kind, data, scope='all')
        if changed:
            if self.on_object is not None:
                self.on_object(obj)
            if self.hub is not None:
                self.hub.notify()
        return obj, changed

    def _user_for(self, sender_id: int) -> dict | None:
        """`nodes` 매핑으로 노드 번호 → 게이트웨이 사용자. 없으면 None (합성 표적)."""
        uid = (self.config.get('nodes') or {}).get(str(sender_id))
        if not uid or self.store is None:
            return None
        if uid not in self._own_user_cache:
            try:
                user = self.store.get_user(uid)
            except Exception:
                user = None
            self._own_user_cache[uid] = user if user and user.get('active') else None
        return self._own_user_cache[uid]


# 0xFFFF(미배정) 이하 노드가 보낸 객체를 저장할 때 쓰는 합성 작성자.
# objects 테이블에는 author_id/unit_id 외래키가 없어 사용자 목록을 오염시키지 않는다.
_SYNTHETIC_ACTOR = {'id': 'mesh', 'username': 'mesh', 'display_name': 'MeshCore', 'callsign': None,
                    'unit_id': 'mesh', 'role': 'member', 'active': True}


def _iso(value: float | None) -> str | None:
    if not value:
        return None
    return datetime.fromtimestamp(value, timezone.utc).isoformat(timespec='seconds')


def _reject_reason(err: Exception) -> str:
    text = str(err)
    if isinstance(err, Forbidden):
        return 'auth'
    if '위치' in text or 'geom' in text.lower():
        return 'geom'
    if '종류' in text:
        return 'kind'
    if '길' in text or '큽니다' in text:
        return 'size'
    return 'kind'


# ── 게이트웨이 객체·위치 → mesh 패킷 (송신 방향, 설계 4.6/6장) ─────────────────────────────────
def _point(data: dict) -> tuple[float, float] | None:
    geom = data.get('geom') or {}
    if geom.get('type') != 'Point':
        return None
    coords = geom.get('coordinates') or []
    if len(coords) < 2:
        return None
    try:
        lon, lat = float(coords[0]), float(coords[1])
    except (TypeError, ValueError):
        return None
    return lat, lon


def _num(value) -> float | None:
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def packet_from_position(pos: dict) -> dict:
    """게이트웨이 팀 위치 → 0x01 PLI."""
    return {'kind': 'pli', 'lat': float(pos['lat']), 'lon': float(pos['lon']), 'alt': None,
            'heading': _num(pos.get('heading')), 'speed': _num(pos.get('speed')),
            'accuracy': _num(pos.get('accuracy')),
            'symbol': codec.contact_symbol_code(pos.get('symbol')),
            'state': codec.position_state_code(pos.get('state'))}


def packet_from_object(obj: dict) -> tuple[dict, int] | None:
    """게이트웨이 공유 객체 → (패킷, 우선순위). mesh 로 보낼 수 없으면 None."""
    kind = obj.get('kind')
    data = obj.get('data') or {}
    label = str(data.get('label') or '')[:40]
    point = _point(data)
    if kind == 'sos':
        if point is None:
            return None
        urgency = codec.SOS_URGENCIES.index(data['urgency']) if data.get('urgency') in codec.SOS_URGENCIES else 0
        return ({'kind': 'sos', 'lat': point[0], 'lon': point[1], 'accuracy': _num(data.get('accuracy')),
                 'urgency': urgency, 'text': str(data.get('note') or data.get('text') or 'SOS')},
                PRIORITY_SOS)
    if kind in ('contact', 'marker'):
        if point is None:
            return None
        affiliation = codec.affiliation_code(data.get('affiliation') or data.get('status'))
        if kind == 'contact':
            symbol = codec.contact_symbol_code(data.get('symbol') or data.get('type'))
            obj_class = 2
        else:
            symbol = codec.marker_symbol_code(data.get('icon'))
            obj_class = 1
        return ({'kind': 'marker', 'affiliation': affiliation, 'obj_class': obj_class, 'symbol': symbol,
                 'confidence': max(0, min(100, int(_num(data.get('confidence')) or 100))),
                 'lat': point[0], 'lon': point[1], 'alt': _num(data.get('alt')),
                 'heading': _num(data.get('heading')), 'speed': _num(data.get('speed')),
                 'label': label}, PRIORITY_OBJECT)
    if kind == 'msg':
        text = str(data.get('text') or '').strip()
        if not text or data.get('file'):
            return None  # 첨부·빈 교신은 mesh 불가 (LTE 복귀 시 전송)
        return ({'kind': 'text', 'text': text,
                 'pos': {'lat': point[0], 'lon': point[1]} if point else None}, PRIORITY_TEXT)
    if kind == 'request':
        med = data.get('medevac') if isinstance(data.get('medevac'), dict) else None
        if med and data.get('type') == 'medevac' and point is not None:
            urgency = med.get('urgency') if isinstance(med.get('urgency'), dict) else {}
            codes = [max(0, min(255, int(_num(urgency.get(c)) or 0))) for c in codec.MEDEVAC_URGENCY_CODES]
            return ({'kind': 'medevac', 'lat': point[0], 'lon': point[1], 'urgency': codes,
                     'equipment': _code_index(codec.MEDEVAC_EQUIPMENT_CODES, med.get('equipment'), 0),
                     'litter': max(0, min(255, int(_num(med.get('litter')) or 0))),
                     'ambulatory': max(0, min(255, int(_num(med.get('ambulatory')) or 0))),
                     'security': _code_index(codec.MEDEVAC_SECURITY_CODES, med.get('security'), 0),
                     'marking': _code_index(codec.MEDEVAC_MARKING_CODES, med.get('marking'), 3),
                     'nationality': _nationality_index(med.get('nationality')),
                     'remarks': str(med.get('remarks') or ''),
                     'radio': str(med.get('radio') or '')}, PRIORITY_OBJECT)
        text = label or str(data.get('note') or '').strip()
        if not text:
            return None
        return ({'kind': 'text', 'text': text,
                 'pos': {'lat': point[0], 'lon': point[1]} if point else None}, PRIORITY_OBJECT)
    return None


def _code_index(codes: tuple[str, ...], value, fallback: int) -> int:
    text = str(value or '').strip()
    return codes.index(text) if text in codes else fallback


def _nationality_index(value) -> int:
    text = str(value or '').strip()
    return codec.MEDEVAC_NATIONALITY_CODES.index(text) if text in codec.MEDEVAC_NATIONALITY_CODES else 5
