"""ATHENA 멀티캐스트 연동 (UDP).

ATHENA 수신기(receiver)는 멀티캐스트 그룹(기본 239.0.0.1:5007)에서 WebSocket 과 같은 JSON 메시지를 주고받는다.
  {"action": "upsert", "target": {...}, "from_ares": false}
  {"action": "delete", "id": "..."}
  {"action": "alert_level", "data": {"level": "YELLOW"}}
  {"action": "sync_request", "data": {}}

- 받기: 받은 메시지를 ATHENA WebSocket 수신과 같은 규칙(Upstream.handle)으로 표적 목록에 넣는다.
- 보내기(설정으로 켠다): 공유 범위 '전체' 인 모바일 표적(접촉 보고·마커)과 팀원 위치를 ATHENA 표적(upsert)으로 보낸다.
  sync_request 를 받으면 보낼 것을 모두 다시 보낸다. 연결할 때는 우리가 sync_request 를 보내 전체 표적을 받는다.
  UDP 는 받는 쪽이 꺼져 있으면 그대로 사라지므로, 보낼 것을 REFRESH_S 마다 다시 보낸다 (ATHENA 가 나중에 켜져도 보이게).
  최근 24시간 안에 지우거나 '내 계통만' 으로 바꾼 모바일 표적은 삭제를 같이 다시 보낸다.
- 되먹임 방지: 보내는 메시지에 origin 을 붙여 자기가 보낸 것은 버리고, 이 게이트웨이가 만든 모바일 표적
  (id 가 mobile- 로 시작하고 내 DB 에 있는 것)이 다른 노드를 거쳐 되돌아와도 다시 넣지 않는다 (지도에 두 번 그려지지 않게).
- 여러 ATHENA · 여러 게이트웨이: 같은 그룹의 모든 노드와 동기화한다. 받은 표적은 자기 ATHENA 목록과 따로 둔다
  (자기 ATHENA 전체 갱신에 지워지지 않게). ATHENA 표적은 SYNC_REQUEST_S 마다 sync_request 로 새로 고치고 ATHENA_TTL_S 뒤 만료.
- 모바일 ↔ 모바일: 다른 아테나 모바일 게이트웨이가 보낸 mobile- 표적은 받아서 표적 목록에 따로 둔다
  (ATHENA 전체 갱신에 지워지지 않게). 그 게이트웨이는 REFRESH_S 마다 다시 보내므로, PEER_TTL_S 동안 소식이 없으면 내린다.

브라우저는 UDP 를 쓸 수 없으므로 멀티캐스트는 게이트웨이가 한다. 게이트웨이가 ATHENA 와 같은 망에 있어야 한다.
"""
import asyncio
import ipaddress
import json
import logging
import socket
import struct
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

log = logging.getLogger('gateway.multicast')

DEFAULTS = {'enabled': False, 'group': '239.0.0.1', 'port': 5007, 'iface': '', 'ttl': 1,
            'send_contacts': False, 'send_positions': False}
MOBILE_PREFIX = 'mobile-'
MAX_PACKET = 60_000
KN_PER_MS = 1.94384
REFRESH_S = 10.0  # 모바일 표적·위치 주기 재전송 간격(초)
# 전체 재전송 패킷 사이 간격(초). Wi-Fi 는 멀티캐스트를 재전송하지 않아 몰아 보내면 AP 큐에서 많이 빠진다
SEND_GAP_S = 0.05
PEER_TTL_S = 60.0  # 다른 모바일 게이트웨이 표적: 이만큼 재전송이 없으면 내린다(초)
# 다른 ATHENA 표적: ATHENA 는 바뀔 때만 보내므로 SYNC_REQUEST_S 마다 전체 재전송을 요청해 새로 고치고,
# ATHENA_TTL_S 동안 소식이 없으면(그 ATHENA 가 꺼졌으면) 내린다
SYNC_REQUEST_S = 300.0
ATHENA_TTL_S = 900.0
MOBILE_TARGET_KINDS = ('contact', 'marker')
# 마커 종류 이름 (app/src/map/marks.ts MARKERS 와 같게)
MARKER_KO = {'rp': '집결지', 'lz': '착륙지대', 'op': '관측소', 'cp': '검문소', 'obj': '목표', 'poi': '관심지점',
             'obs': '장애물', 'mine': '지뢰·기뢰', 'ied': 'IED', 'cas': '사상자'}

# 단말 부호 → ATHENA 표적 종류 (그 밖의 지상 부대 부호는 land)
TYPE_BY_SYMBOL = {
    **dict.fromkeys(('aircraft', 'helicopter', 'missile', 'uav', 'p3c'), 'aircraft'),
    **dict.fromkeys(('ship', 'command_ship', 'usv', 'emergency_point', 'sonobuoy'), 'ship'),
    **dict.fromkeys(('submarine', 'torpedo', 'uuv'), 'submarine'),
    **dict.fromkeys(('space', 'ballistic_missile'), 'space'),
}


class ConfigError(ValueError):
    pass


def validate(raw: dict) -> dict:
    """설정 검사. 빠진 값은 기본값."""
    cfg = {**DEFAULTS, **{k: v for k, v in (raw or {}).items() if k in DEFAULTS}}
    try:
        group = ipaddress.IPv4Address(str(cfg['group']).strip())
    except ValueError as e:
        raise ConfigError('멀티캐스트 주소가 올바르지 않습니다') from e
    if not group.is_multicast:
        raise ConfigError('멀티캐스트 주소는 224.0.0.0 ~ 239.255.255.255 사이여야 합니다')
    iface = str(cfg['iface'] or '').strip()
    if iface:
        try:
            ipaddress.IPv4Address(iface)
        except ValueError as e:
            raise ConfigError('수신 인터페이스는 IPv4 주소여야 합니다 (비우면 자동)') from e
    try:
        port, ttl = int(cfg['port']), int(cfg['ttl'])
    except (TypeError, ValueError) as e:
        raise ConfigError('포트·TTL 은 숫자여야 합니다') from e
    if not 1 <= port <= 65535:
        raise ConfigError('포트는 1~65535 사이여야 합니다')
    if not 1 <= ttl <= 32:
        raise ConfigError('TTL 은 1~32 사이여야 합니다')
    return {'enabled': bool(cfg['enabled']), 'group': str(group), 'port': port, 'iface': iface, 'ttl': ttl,
            'send_contacts': bool(cfg['send_contacts']), 'send_positions': bool(cfg['send_positions'])}


def local_ipv4() -> list[str]:
    """이 PC 의 IPv4 주소 (루프백·링크로컬 제외). 멀티캐스트 수신 인터페이스 후보."""
    ips: list[str] = []
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.append(info[4][0])
    except OSError:
        pass
    # 기본 경로의 주소 (UDP connect 는 패킷을 보내지 않는다)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(('10.255.255.255', 1))
            ips.insert(0, s.getsockname()[0])
    except OSError:
        pass
    out = []
    for ip in ips:
        if ip.startswith(('127.', '169.254.', '0.')) or ip in out:
            continue
        out.append(ip)
    return out


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def contact_target(obj: dict) -> dict | None:
    """모바일 표적(접촉 보고·마커) → ATHENA 표적. 위치가 없으면 None.
    마커는 피아가 없어 미식별, 부호는 육상 지점으로 보낸다."""
    d = obj.get('data') or {}
    geom = d.get('geom') or {}
    if geom.get('type') != 'Point':
        return None
    lon, lat = geom['coordinates'][:2]
    if obj.get('kind') == 'marker':
        name = str(d.get('label') or MARKER_KO.get(str(d.get('icon')), '마커'))[:40]
        t = {'id': MOBILE_PREFIX + obj['id'], 'tn': d.get('tn'), 'name': name, 'type': 'land', 'status': 'unidentified',
             'latitude': lat, 'longitude': lon, 'symbol': 'land_point', 'last_update': obj.get('updated_at') or _now()}
        return {k: v for k, v in t.items() if v not in (None, '')}
    symbol = str(d.get('symbol') or '')
    t = {'id': MOBILE_PREFIX + obj['id'], 'tn': d.get('tn'), 'name': str(d.get('label') or '접촉 보고')[:40],
         'type': TYPE_BY_SYMBOL.get(symbol, 'land'), 'status': d.get('affiliation') or 'unidentified',
         'latitude': lat, 'longitude': lon, 'symbol': symbol or None, 'echelon': d.get('echelon'),
         'last_update': obj.get('updated_at') or _now()}
    return {k: v for k, v in t.items() if v not in (None, '')}


def position_target(pos: dict) -> dict:
    """팀원 위치(PLI) → ATHENA 아군 표적. 단말 속력(m/s)은 노트로 바꾼다."""
    symbol = str(pos.get('symbol') or '')
    t = {'id': f"{MOBILE_PREFIX}pos-{pos['user_id']}", 'tn': pos.get('tn'), 'name': pos.get('callsign') or pos.get('display_name'),
         'type': TYPE_BY_SYMBOL.get(symbol, 'land'), 'status': 'friendly',
         'latitude': pos['lat'], 'longitude': pos['lon'], 'symbol': symbol or None,
         'heading': pos.get('heading'),
         'speed': round(pos['speed'] * KN_PER_MS, 1) if isinstance(pos.get('speed'), (int, float)) else None,
         'last_update': datetime.fromtimestamp(pos['t'] / 1000, timezone.utc).isoformat(timespec='seconds')}
    return {k: v for k, v in t.items() if v not in (None, '')}


def open_group_socket(cfg: dict) -> tuple[socket.socket, str | None, str | None]:
    """그룹에 참가한 소켓. (소켓, 실제 참가한 인터페이스 주소 또는 None(0.0.0.0), 경고 문구 또는 None).
    인터페이스를 비우면(자동) 0.0.0.0 → 이 PC 의 IPv4 주소들 순서로 되는 것을 쓴다
    (윈도우는 기본 멀티캐스트 경로가 없으면 0.0.0.0 참가가 WinError 10065 로 실패한다).
    ATHENA 멀티캐스트와 ATAK CoT 가 함께 쓴다."""
    local = local_ipv4()
    iface_cfg = cfg['iface']
    warning = None
    if iface_cfg and iface_cfg not in local:
        # 같은 설정을 여러 PC(리눅스 서버·다른 ATHENA PC)에서 함께 쓰는 경우: 다른 PC 주소면 이 PC 에서는 자동으로
        warning = f"인터페이스 {iface_cfg} 는 이 PC 주소가 아니라 자동으로 연결합니다 (이 PC: {', '.join(local) or '찾지 못함'})"
        iface_cfg = ''
    tries = [iface_cfg] if iface_cfg else ['0.0.0.0', *local]
    last: OSError | None = None
    for iface_ip in tries:
        try:
            return _join(cfg, iface_ip), (None if iface_ip == '0.0.0.0' else iface_ip), warning
        except OSError as e:
            last = e
    raise last or OSError('수신할 인터페이스가 없습니다')


def _join(cfg: dict, iface_ip: str) -> socket.socket:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    try:
        # 같은 PC 에서 ATHENA 가 같은 포트로 받고 있어도 함께 받을 수 있게
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        if hasattr(socket, 'SO_REUSEPORT'):
            try:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
            except OSError:
                pass
        sock.bind(('', cfg['port']))
        iface = socket.inet_aton(iface_ip)
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, struct.pack('4s4s', socket.inet_aton(cfg['group']), iface))
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, cfg['ttl'])
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 1)  # 같은 PC 의 ATHENA 도 받게
        if iface_ip != '0.0.0.0':
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, iface)
        sock.setblocking(False)
        return sock
    except OSError:
        sock.close()
        raise


class _Protocol(asyncio.DatagramProtocol):
    def __init__(self, owner: 'Multicast'):
        self.owner = owner

    def datagram_received(self, data: bytes, addr) -> None:
        self.owner.received(data, addr)

    def error_received(self, exc: Exception) -> None:
        self.owner.error = f'{type(exc).__name__}: {exc}'


class Multicast:
    def __init__(self, path: Path, upstream, contacts, positions, removed=list, is_own=lambda _id: False):
        """contacts(): 보낼 모바일 표적 객체, positions(): 팀원 위치, removed(): ATHENA 에서 내릴 모바일 표적 id
        (재전송·sync_request 응답용). is_own(id): mobile- 를 뗀 id 가 이 게이트웨이가 만든 표적인가."""
        self.path = path
        self.upstream = upstream
        self.contacts = contacts
        self.positions = positions
        self.removed = removed
        self.is_own = is_own
        self.origin = f'athena-mobile:{uuid.uuid4().hex[:8]}'
        self.config = self._load()
        self.transport: asyncio.DatagramTransport | None = None
        self.error: str | None = None
        self.rx = self.tx = self.dropped = 0
        self.last_rx: float | None = None
        self.last_rx_from: str | None = None
        self.refresh_s = REFRESH_S
        self._refresh_task: asyncio.Task | None = None
        self._pace_task: asyncio.Task | None = None
        self.iface_in_use: str | None = None  # 실제로 그룹에 참가한 인터페이스 (자동이면 고른 주소)
        self.warning: str | None = None       # 설정한 인터페이스가 이 PC 주소가 아니어서 자동으로 바꿨을 때
        self._last_sync_req = 0.0

    # ── 설정 ──
    def _load(self) -> dict:
        try:
            return validate(json.loads(self.path.read_text(encoding='utf-8')))
        except FileNotFoundError:
            return dict(DEFAULTS)
        except (ValueError, OSError) as e:
            log.warning('멀티캐스트 설정을 읽지 못해 기본값을 씁니다: %s', e)
            return dict(DEFAULTS)

    async def configure(self, raw: dict) -> dict:
        cfg = validate(raw)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(self.path.name + '.tmp')
        tmp.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding='utf-8')
        tmp.replace(self.path)
        self.config = cfg
        await self.start()
        return self.status()

    def status(self) -> dict:
        return {'config': self.config, 'running': self.transport is not None, 'error': self.error,
                'iface_in_use': self.iface_in_use, 'local_ips': local_ipv4(), 'warning': self.warning,
                'rx': self.rx, 'tx': self.tx, 'dropped': self.dropped, 'last_rx_from': self.last_rx_from,
                'last_rx_age_s': round(time.time() - self.last_rx, 1) if self.last_rx else None}

    # ── 소켓 ──
    async def start(self) -> None:
        self.stop()
        self.error = None
        self.iface_in_use = None
        self.warning = None
        if not self.config['enabled']:
            return
        try:
            sock = self._open_socket()
            loop = asyncio.get_running_loop()
            self.transport, _ = await loop.create_datagram_endpoint(lambda: _Protocol(self), sock=sock)
            log.info('멀티캐스트 연결: %s:%s (인터페이스 %s)', self.config['group'], self.config['port'],
                     self.config['iface'] or '자동')
        except OSError as e:
            self.error = f'연결 실패: {e.strerror or e}'
            log.warning('멀티캐스트 %s', self.error)
            return
        # ATHENA 는 표적이 바뀔 때만 보낸다. 연결하자마자 전체 표적을 다시 보내 달라고 요청한다
        self.request_sync()
        self.sync_all()
        self._refresh_task = asyncio.create_task(self._refresh_loop())

    async def _refresh_loop(self) -> None:
        while True:
            await asyncio.sleep(self.refresh_s)
            try:
                now = time.time()
                self.upstream.book.prune_peers(now, PEER_TTL_S)
                if now - self._last_sync_req >= SYNC_REQUEST_S:
                    self.request_sync()
                self.sync_all()
            except Exception as e:  # 한 번 실패해도 재전송은 계속한다
                log.warning('멀티캐스트 재전송 실패: %s', e)

    def stop(self) -> None:
        if self._refresh_task:
            self._refresh_task.cancel()
            self._refresh_task = None
        if self._pace_task:
            self._pace_task.cancel()
            self._pace_task = None
        if self.transport:
            self.transport.close()
            self.transport = None

    def _open_socket(self) -> socket.socket:
        sock, self.iface_in_use, self.warning = open_group_socket(self.config)
        if self.warning:
            log.warning('멀티캐스트 %s', self.warning)
        return sock

    # ── 받기 ──
    def received(self, data: bytes, addr) -> None:
        try:
            msg = json.loads(data.decode('utf-8'))
        except (UnicodeDecodeError, ValueError):
            self.dropped += 1
            return
        if not isinstance(msg, dict) or msg.get('origin') == self.origin:
            return
        target = msg.get('target') if isinstance(msg.get('target'), dict) else None
        tid = str((target or {}).get('id') or msg.get('id') or msg.get('target_id') or '')
        peer = tid.startswith(MOBILE_PREFIX)
        if peer and self.is_own(tid[len(MOBILE_PREFIX):]):
            return  # 내가 만든 모바일 표적이 되돌아온 것
        self.rx += 1
        self.last_rx = time.time()
        self.last_rx_from = f'{addr[0]}:{addr[1]}'
        if peer:
            # 다른 모바일 게이트웨이의 표적. ATHENA 연결 상태와는 상관없다
            action = msg.get('action')
            if action in ('upsert', 'update') and target:
                self.upstream.book.peer_upsert(target, self.last_rx)
            elif action == 'delete':
                self.upstream.book.delete(tid)
            return
        self.upstream.last_mcast_at = self.last_rx
        if not self.upstream.upstream_connected and self.upstream.source != 'direct':
            self.upstream._set_status(True, 'multicast')
        action = msg.get('action')
        if action == 'sync_request':
            self.sync_all()
            return
        # 다른 ATHENA 의 표적: 자기 ATHENA 목록과 따로 둔다 (자기 ATHENA 전체 갱신에 지워지지 않게)
        if action in ('upsert', 'update') and target:
            self.upstream.last_message_at = self.last_rx
            self.upstream.book.peer_upsert(target, self.last_rx, ATHENA_TTL_S)
        elif action == 'targets_update' and isinstance(msg.get('data'), list):
            self.upstream.last_message_at = self.last_rx
            for t in msg['data']:
                if isinstance(t, dict) and not str(t.get('id', '')).startswith(MOBILE_PREFIX):
                    self.upstream.book.peer_upsert(t, self.last_rx, ATHENA_TTL_S)
        elif action == 'delete' and tid:
            self.upstream.book.delete(tid)
        else:
            self.upstream.handle(msg)  # 경계 단계 등

    # ── 보내기 ──
    def _send(self, msg: dict) -> None:
        if not self.transport:
            return
        data = json.dumps({**msg, 'origin': self.origin}, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        if len(data) > MAX_PACKET:
            self.dropped += 1
            return
        try:
            self.transport.sendto(data, (self.config['group'], self.config['port']))
            self.tx += 1
        except OSError as e:
            self.error = f'송신 실패: {e.strerror or e}'

    def request_sync(self) -> None:
        """같은 그룹의 ATHENA·게이트웨이에 전체 표적을 다시 보내 달라고 한다."""
        self._last_sync_req = time.time()
        self._send({'action': 'sync_request', 'data': {}})

    def _upsert(self, target: dict | None) -> None:
        if target:
            self._send({'action': 'upsert', 'target': target, 'from_ares': False})

    def _delete(self, target_id: str) -> None:
        self._send({'action': 'delete', 'id': target_id, 'target_id': target_id})

    def object_changed(self, obj: dict) -> None:
        if obj.get('kind') not in MOBILE_TARGET_KINDS or not self.config['send_contacts']:
            return
        if obj.get('deleted') or obj.get('scope') != 'all':
            # 지웠거나 '내 계통만' 으로 바꾼 모바일 표적은 ATHENA 에서도 내린다
            self._delete(MOBILE_PREFIX + obj['id'])
        else:
            self._upsert(contact_target(obj))

    def position_changed(self, pos: dict) -> None:
        if self.config['send_positions']:
            self._upsert(position_target(pos))

    def sync_all(self) -> None:
        msgs = []
        if self.config['send_contacts']:
            for obj in self.contacts():
                if t := contact_target(obj):
                    msgs.append({'action': 'upsert', 'target': t, 'from_ares': False})
            # 삭제도 한 번만 보내면 그때 꺼져 있던 ATHENA 에 표적이 남는다
            for obj_id in self.removed():
                tid = MOBILE_PREFIX + obj_id
                msgs.append({'action': 'delete', 'id': tid, 'target_id': tid})
        if self.config['send_positions']:
            for pos in self.positions():
                msgs.append({'action': 'upsert', 'target': position_target(pos), 'from_ares': False})
        if self._pace_task:
            self._pace_task.cancel()  # 새 전체 목록이 이전 것을 대신한다
            self._pace_task = None
        if not msgs:
            return
        self._send(msgs[0])
        try:
            self._pace_task = asyncio.get_running_loop().create_task(self._send_paced(msgs[1:]))
        except RuntimeError:  # 이벤트 루프 밖(테스트 등)이면 나머지도 바로 보낸다
            for msg in msgs[1:]:
                self._send(msg)

    async def _send_paced(self, msgs: list[dict]) -> None:
        for msg in msgs:
            await asyncio.sleep(SEND_GAP_S)
            self._send(msg)
