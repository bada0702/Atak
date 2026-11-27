"""ATAK 연동 (CoT, 망 안 멀티캐스트).

현장 ATAK 단말과 위치·표적을 주고받는다. ATAK 의 기본 SA 그룹(239.2.3.1:6969, UDP)에 CoT XML(TAK protocol v0)을 보내고 받는다.
- 보내기: 팀원 위치, 공유 범위 '전체'인 접촉 보고·마커, (설정 시) ATHENA 표적. 지우거나 '내 계통만'으로 바꾸면 삭제(t-x-d-d)를 보낸다.
- 받기: ATAK 단말의 위치와 그 단말이 찍은 표적·지점을 읽기 전용 표적('atak-<uid>')으로 표적 목록에 넣는다. 저장하지 않는다.
- CoT 는 평문이다. 망(무전기) 자체 암호화가 있는 곳에서만 켠다.
설계: docs/superpowers/specs/2026-11-28-cot-atak-design.md
"""
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

from .multicast import MARKER_KO, TYPE_BY_SYMBOL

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
