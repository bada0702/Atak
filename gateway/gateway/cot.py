"""ATAK 연동 (CoT, 망 안 멀티캐스트).

현장 ATAK 단말과 위치·표적을 주고받는다. ATAK 의 기본 SA 그룹(239.2.3.1:6969, UDP)에 CoT XML(TAK protocol v0)을 보내고 받는다.
- 보내기: 팀원 위치, 공유 범위 '전체'인 접촉 보고·마커, (설정 시) ATHENA 표적. 지우거나 '내 계통만'으로 바꾸면 삭제(t-x-d-d)를 보낸다.
- 받기: ATAK 단말의 위치와 그 단말이 찍은 표적·지점을 읽기 전용 표적('atak-<uid>')으로 표적 목록에 넣는다. 저장하지 않는다.
- CoT 는 평문이다. 망(무전기) 자체 암호화가 있는 곳에서만 켠다.
설계: docs/superpowers/specs/2026-11-28-cot-atak-design.md
"""
import asyncio
import json
import logging
import time
import uuid
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path

from . import multicast
from .multicast import MARKER_KO, TYPE_BY_SYMBOL, ConfigError, local_ipv4, open_group_socket

log = logging.getLogger('gateway.cot')

STALE_POS_S = 120
STALE_OBJ_S = 600
STALE_TARGET_S = 120
UNKNOWN = '9999999'  # CoT 관례: 고도·오차를 모름

# 표적 종류 → CoT 차원 글자
DIMENSION = {'aircraft': 'A', 'ship': 'S', 'submarine': 'U', 'space': 'P'}
# 우리 피아 값 → CoT 피아 글자 (ATHENA 의 danger 도 적)
AFFILIATION = {'friendly': 'f', 'enemy': 'h', 'danger': 'h', 'neutral': 'n'}


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.') + f'{int(ts * 1000) % 1000:03d}Z'


def uid_for_object(node: str, obj_id: str) -> str:
    return f'athena-{node}-{obj_id}'


def _cot_type(affiliation: str | None, symbol: str | None, unit: bool) -> str:
    """피아·부호 → CoT type. 지상이면서 부대 부호면(또는 팀원 위치면) G-U-C."""
    aff = AFFILIATION.get(str(affiliation or ''), 'u')
    dim = DIMENSION.get(TYPE_BY_SYMBOL.get(str(symbol or ''), 'land'), 'G')
    return f'a-{aff}-{dim}' + ('-U-C' if dim == 'G' and unit else '')


def _event(uid: str, cot_type: str, how: str, now: float, stale_s: float,
           lat: float, lon: float, ce=None, callsign: str | None = None) -> tuple[ET.Element, ET.Element]:
    ev = ET.Element('event', {'version': '2.0', 'uid': uid, 'type': cot_type, 'how': how,
                              'time': _iso(now), 'start': _iso(now), 'stale': _iso(now + stale_s)})
    ET.SubElement(ev, 'point', {'lat': str(lat), 'lon': str(lon), 'hae': UNKNOWN,
                                'ce': str(round(ce)) if isinstance(ce, (int, float)) else UNKNOWN, 'le': UNKNOWN})
    detail = ET.SubElement(ev, 'detail')
    if callsign:
        ET.SubElement(detail, 'contact', {'callsign': callsign})
    return ev, detail


def _bytes(ev: ET.Element) -> bytes:
    return ET.tostring(ev, encoding='utf-8', xml_declaration=True)


def position_event(pos: dict, node: str, now: float) -> bytes:
    """팀원 위치(Positions 항목) → ATAK 아군 SA."""
    ev, detail = _event(f"athena-{node}-pos-{pos['user_id']}", _cot_type('friendly', pos.get('symbol'), True), 'm-g',
                        now, STALE_POS_S, pos['lat'], pos['lon'], pos.get('accuracy'),
                        pos.get('callsign') or pos.get('display_name'))
    ET.SubElement(detail, '__group', {'name': 'Cyan', 'role': 'Team Member'})
    track = {}
    if isinstance(pos.get('heading'), (int, float)):
        track['course'] = str(round(pos['heading']))
    if isinstance(pos.get('speed'), (int, float)):
        track['speed'] = str(float(pos['speed']))  # CoT 속력은 m/s
    if track:
        ET.SubElement(detail, 'track', track)
    return _bytes(ev)


def object_event(obj: dict, node: str, now: float) -> bytes | None:
    """접촉 보고·마커 → CoT 표적. 위치가 점이 아니면 None. 마커는 피아가 없어 미상 지상 지점."""
    d = obj.get('data') or {}
    geom = d.get('geom') or {}
    if geom.get('type') != 'Point':
        return None
    lon, lat = geom['coordinates'][:2]
    if obj.get('kind') == 'marker':
        cot_type = 'a-u-G'
        name = str(d.get('label') or MARKER_KO.get(str(d.get('icon')), '마커'))
    else:
        cot_type = _cot_type(d.get('affiliation'), d.get('symbol'), bool(d.get('symbol')))
        name = str(d.get('label') or '접촉 보고')
    ev, _ = _event(uid_for_object(node, obj['id']), cot_type, 'h-g-i-g-o', now, STALE_OBJ_S, lat, lon, None, name[:40])
    return _bytes(ev)


def target_event(t: dict, node: str, now: float) -> bytes | None:
    """ATHENA 표적(slim 형식) → CoT 표적."""
    try:
        lat, lon = float(t['latitude']), float(t['longitude'])
    except (KeyError, TypeError, ValueError):
        return None
    dim_type = DIMENSION.get(str(t.get('type') or ''), 'G')
    cot_type = f"a-{AFFILIATION.get(str(t.get('status') or ''), 'u')}-{dim_type}"
    ev, detail = _event(f"athena-{node}-t-{t['id']}", cot_type, 'm-g', now, STALE_TARGET_S, lat, lon, None,
                        str(t.get('name') or t['id'])[:40])
    track = {}
    if isinstance(t.get('heading'), (int, float)):
        track['course'] = str(round(t['heading']))
    if isinstance(t.get('speed'), (int, float)):
        track['speed'] = str(round(t['speed'] / 1.94384, 2))  # 표적 속력은 노트 → m/s
    if track:
        ET.SubElement(detail, 'track', track)
    return _bytes(ev)


def delete_event(uid: str, now: float) -> bytes:
    """ATAK 에서 uid 표적을 지우게 한다."""
    ev, detail = _event(f'{uid}-del', 't-x-d-d', 'h-g-i-g-o', now, 20, 0.0, 0.0)
    ET.SubElement(detail, 'link', {'uid': uid, 'relation': 'none', 'type': 'none'})
    ET.SubElement(detail, '__forcedelete')
    return _bytes(ev)


# ── 받기 (ATAK → 아테나) ──
MAX_EVENT_BYTES = 65536
TTL_MIN_S = 30.0
TTL_MAX_S = 3600.0
KN_PER_MS = 1.94384
MAX_UID = 120
# CoT 피아 글자 → 우리 피아 값 (a: 가정 아군, s: 의심, j: 조커, k: 페이커 — 적 쪽으로 본다)
STATUS_OF = {'f': 'friendly', 'a': 'friendly', 'h': 'enemy', 's': 'enemy', 'j': 'enemy', 'k': 'enemy', 'n': 'neutral'}
KIND_OF = {'A': 'aircraft', 'S': 'ship', 'U': 'submarine', 'P': 'space'}


def _parse_time(value: str | None) -> float | None:
    try:
        return datetime.fromisoformat(str(value).replace('Z', '+00:00')).timestamp()
    except (TypeError, ValueError):
        return None


def _num(value) -> float | None:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return v if v == v and abs(v) != float('inf') else None


def parse_event(data: bytes, now: float) -> dict | None:
    """ATAK CoT XML → {'op': 'upsert', 'target', 'ttl'} 또는 {'op': 'delete', 'id'}. 받지 않을 것·이상한 것은 None.

    표준 라이브러리 XML 파서는 엔티티 확장을 막지 못하므로, 파싱 전에 DOCTYPE·ENTITY 가 든 것과 큰 것을 버린다."""
    if len(data) > MAX_EVENT_BYTES:
        return None
    low = data.lower()
    if b'<!doctype' in low or b'<!entity' in low:
        return None
    try:
        ev = ET.fromstring(data)
    except (ET.ParseError, ValueError):
        return None
    if ev.tag != 'event':
        return None
    uid = str(ev.get('uid') or '')[:MAX_UID]
    cot_type = str(ev.get('type') or '')
    if not uid or uid.startswith('athena-'):
        return None  # 아테나 게이트웨이가 보낸 것 (자기 것이거나, 다른 게이트웨이 것은 ATHENA 멀티캐스트로 이미 들어온다)
    if cot_type == 't-x-d-d':
        link = ev.find('detail/link')
        target = str(link.get('uid') or '')[:MAX_UID] if link is not None else ''
        return {'op': 'delete', 'id': f'atak-{target}'} if target and not target.startswith('athena-') else None
    parts = cot_type.split('-')
    if parts[0] == 'a' and len(parts) >= 3:
        status, kind = STATUS_OF.get(parts[1], 'unidentified'), KIND_OF.get(parts[2], 'land')
    elif cot_type.startswith('b-m-p-'):
        status, kind = 'unidentified', 'land'
    else:
        return None  # 핑(t-x-c-t)·채팅(b-t-f) 등
    pt = ev.find('point')
    lat, lon = (_num(pt.get('lat')), _num(pt.get('lon'))) if pt is not None else (None, None)
    if lat is None or lon is None or not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return None
    contact = ev.find('detail/contact')
    name = str(contact.get('callsign') or '') if contact is not None else ''
    target = {'id': f'atak-{uid}', 'name': (name or uid[-8:])[:40], 'type': kind, 'status': status,
              'latitude': lat, 'longitude': lon, 'source_type': 'atak', 'last_update': _iso(now)}
    track = ev.find('detail/track')
    if track is not None:
        course, speed = _num(track.get('course')), _num(track.get('speed'))
        if course is not None:
            target['heading'] = round(course) % 360
        if speed is not None and speed >= 0:
            target['speed'] = round(speed * KN_PER_MS, 1)
    stale = _parse_time(ev.get('stale'))
    ttl = min(TTL_MAX_S, max(TTL_MIN_S, stale - now)) if stale is not None else TTL_MIN_S
    return {'op': 'upsert', 'target': target, 'ttl': ttl}


# ── 송수신 ──
DEFAULTS = {'enabled': False, 'group': '239.2.3.1', 'port': 6969, 'iface': '', 'ttl': 1,
            'send_positions': True, 'send_contacts': True, 'send_athena': False, 'receive': True}
FLAGS = ('send_positions', 'send_contacts', 'send_athena', 'receive')
REFRESH_S = 30.0  # 살아 있는 것·최근 지운 것의 재전송 간격(초) — UDP 는 유실된다
PACE_S = 0.05     # 전체 재전송을 한꺼번에 쏟지 않는 간격
MAX_ATAK_TARGETS = 1000
SENT_KINDS = ('contact', 'marker')


def validate(raw: dict) -> dict:
    """설정 검사. 망 값은 ATHENA 멀티캐스트와 같은 규칙 (ConfigError)."""
    cfg = {**DEFAULTS, **{k: v for k, v in (raw or {}).items() if k in DEFAULTS}}
    net = multicast.validate({k: cfg[k] for k in ('enabled', 'group', 'port', 'iface', 'ttl')})
    return {**{k: net[k] for k in ('enabled', 'group', 'port', 'iface', 'ttl')}, **{k: bool(cfg[k]) for k in FLAGS}}


class _Protocol(asyncio.DatagramProtocol):
    def __init__(self, owner: 'Cot'):
        self.owner = owner

    def datagram_received(self, data: bytes, addr) -> None:
        self.owner.received(data, addr)

    def error_received(self, exc: Exception) -> None:
        self.owner.error = f'{type(exc).__name__}: {exc}'


class Cot:
    def __init__(self, path: Path, book, contacts, positions, removed, athena):
        """contacts(): 공유 범위 '전체'인 접촉 보고·마커, positions(): 팀원 위치, removed(): 최근 지운 객체 id,
        athena(): 표적 목록 (ATHENA 표적 보내기용, atak-·mobile- 은 빼고 보낸다)."""
        self.path = path
        self.book = book
        self.contacts, self.positions, self.removed, self.athena = contacts, positions, removed, athena
        self.node = self._load_node()
        self.config = self._load()
        self.transport: asyncio.DatagramTransport | None = None
        self.error: str | None = None
        self.warning: str | None = None
        self.iface_in_use: str | None = None
        self.rx = self.tx = self.dropped = 0
        self.last_rx: float | None = None
        self.refresh_s = REFRESH_S
        self._refresh_task: asyncio.Task | None = None
        self._pace_task: asyncio.Task | None = None

    # ── 설정 ──
    def _load_node(self) -> str:
        """이 게이트웨이의 고정 id. 켤 때마다 바뀌면 재시작 때마다 ATAK 지도에 같은 표적이 stale 까지 두 개씩 남는다."""
        f = self.path.with_name('cot-node')
        try:
            node = f.read_text(encoding='utf-8').strip()
            if node:
                return node
        except OSError:
            pass
        node = uuid.uuid4().hex[:8]
        try:
            f.parent.mkdir(parents=True, exist_ok=True)
            f.write_text(node, encoding='utf-8')
        except OSError as e:
            log.warning('CoT 게이트웨이 id 를 저장하지 못했습니다: %s', e)
        return node

    def _load(self) -> dict:
        try:
            return validate(json.loads(self.path.read_text(encoding='utf-8')))
        except FileNotFoundError:
            return dict(DEFAULTS)
        except (ValueError, OSError) as e:
            log.warning('ATAK 연동 설정을 읽지 못해 기본값을 씁니다: %s', e)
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

    def _atak_count(self) -> int:
        return sum(1 for tid in self.book.view(None) if tid.startswith('atak-'))

    def status(self) -> dict:
        return {'config': self.config, 'running': self.transport is not None, 'error': self.error, 'warning': self.warning,
                'iface_in_use': self.iface_in_use, 'local_ips': local_ipv4(), 'node': self.node,
                'rx': self.rx, 'tx': self.tx, 'dropped': self.dropped, 'atak_targets': self._atak_count(),
                'last_rx_age_s': round(time.time() - self.last_rx, 1) if self.last_rx else None}

    # ── 소켓 ──
    async def start(self) -> None:
        self.stop()
        self.error = self.warning = self.iface_in_use = None
        if not self.config['enabled']:
            return
        try:
            sock, self.iface_in_use, self.warning = open_group_socket(self.config)
            loop = asyncio.get_running_loop()
            self.transport, _ = await loop.create_datagram_endpoint(lambda: _Protocol(self), sock=sock)
            log.info('ATAK CoT 연결: %s:%s', self.config['group'], self.config['port'])
        except OSError as e:
            self.error = f'연결 실패: {e.strerror or e}'
            log.warning('ATAK CoT %s', self.error)
            return
        self.sync_all()
        self._refresh_task = asyncio.create_task(self._refresh_loop())

    async def _refresh_loop(self) -> None:
        while True:
            await asyncio.sleep(self.refresh_s)
            try:
                # 만료 초가 없는 표적(ATHENA 멀티캐스트의 다른 게이트웨이 것)은 멀티캐스트 기준을 그대로 쓴다
                self.book.prune_peers(time.time(), multicast.PEER_TTL_S)
                self.sync_all()
            except Exception as e:  # 한 번 실패해도 재전송은 계속한다
                log.warning('ATAK CoT 재전송 실패: %s', e)

    def stop(self) -> None:
        for task in (self._refresh_task, self._pace_task):
            if task:
                task.cancel()
        self._refresh_task = self._pace_task = None
        if self.transport:
            self.transport.close()
            self.transport = None

    def _send(self, data: bytes) -> None:
        if not self.transport:
            return
        try:
            self.transport.sendto(data, (self.config['group'], self.config['port']))
            self.tx += 1
        except OSError as e:
            self.error = f'송신 실패: {e.strerror or e}'

    # ── 보내기 ──
    def object_changed(self, obj: dict) -> None:
        if obj.get('kind') not in SENT_KINDS or not self.config['send_contacts']:
            return
        if obj.get('deleted') or obj.get('scope') != 'all':
            # 지웠거나 '내 계통만' 으로 바꾼 것은 ATAK 에서도 내린다
            self._send(delete_event(uid_for_object(self.node, obj['id']), time.time()))
        elif data := object_event(obj, self.node, time.time()):
            self._send(data)

    def position_changed(self, pos: dict) -> None:
        if self.config['send_positions']:
            self._send(position_event(pos, self.node, time.time()))

    def sync_all(self) -> None:
        now = time.time()
        out: list[bytes] = []
        if self.config['send_contacts']:
            out += [d for o in self.contacts() if (d := object_event(o, self.node, now))]
            out += [delete_event(uid_for_object(self.node, oid), now) for oid in self.removed()]
        if self.config['send_positions']:
            # 보고가 끊긴 팀원은 다시 보내지 않는다 (ATAK 지도에 현재 위치처럼 남지 않게)
            out += [position_event(p, self.node, now) for p in self.positions()
                    if now - (p.get('t') or 0) / 1000 <= STALE_POS_S]
        if self.config['send_athena']:
            out += [d for t in self.athena() if not str(t.get('id', '')).startswith(('atak-', 'mobile-'))
                    and (d := target_event(t, self.node, now))]
        if self._pace_task:
            self._pace_task.cancel()  # 새 전체 목록이 이전 것을 대신한다
            self._pace_task = None
        if not out:
            return
        self._send(out[0])
        try:
            self._pace_task = asyncio.get_running_loop().create_task(self._send_paced(out[1:]))
        except RuntimeError:  # 이벤트 루프 밖(시험 등)이면 나머지도 바로
            for d in out[1:]:
                self._send(d)

    async def _send_paced(self, items: list[bytes]) -> None:
        for d in items:
            await asyncio.sleep(PACE_S)
            self._send(d)

    # ── 받기 ──
    def received(self, data: bytes, addr) -> None:
        if not self.config['receive']:
            return
        now = time.time()
        r = parse_event(data, now)
        if r is None:
            self.dropped += 1
            return
        self.rx += 1
        self.last_rx = now
        if r['op'] == 'delete':
            self.book.delete(r['id'])
            return
        tid = r['target']['id']
        if tid not in self.book.view(None) and self._atak_count() >= MAX_ATAK_TARGETS:
            self.dropped += 1
            self.warning = f'받은 ATAK 표적이 {MAX_ATAK_TARGETS}개를 넘어 새 표적을 버리고 있습니다'
            return
        self.book.peer_upsert(r['target'], now, r['ttl'])
