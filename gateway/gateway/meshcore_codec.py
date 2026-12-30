"""Atak × MeshCore 바이너리 코덱 (파이썬) — `app/src/core/meshcore/codec.ts` 와 **바이트 단위로 같다**.

설계서 `reports/atak-meshcore-design-20261230.md` 5장을 그대로 옮긴 대칭 구현이다.

  · MeshCore `0x3E` Channel Data Datagram 송신 프레이밍 / `0x1B` Channel Data 수신 파싱
  · Atak 공통 프레임 헤더 11B + CRC-8/ATM(poly 0x07, init 0x00, xorout 0x00)
  · 패킷 `0x01`~`0x07` 인코드/디코드 (본문 ≤ 152B, 프레임 ≤ 163B)
  · `ts_delta`(24비트, 2026-01-01T00:00:00Z 기준) 복원과 stale 판정
  · `(sender_id, seq)` 중복 제거 (LRU 512 / TTL 5분)

TS 쪽 이름과의 대응: `encodePacket`→`encode_packet`, `decodePacket`→`decode_packet`,
`senderId`→`sender_id`, `tsDelta`→`ts_delta`, `objClass`→`obj_class`, `batteryPct`→`battery_pct`,
`snrX4`→`snr_x4`, `linkMode`→`link_mode`, `queueLen`→`queue_len`, `companionBatteryPct`→`companion_battery_pct`,
`ackStatus`→`ack_status`, `ackSeq`→`ack_seq`, `ackSender`→`ack_sender`.

패킷은 dict 로 다룬다 (TS 객체와 같은 모양, 키만 snake_case).

    {'kind': 'pli', 'lat': 37.5, 'lon': 127.25, 'alt': 42, 'heading': 90, 'speed': 1.5,
     'accuracy': 5, 'symbol': 1, 'state': 1}

이 모듈은 게이트웨이의 다른 모듈을 import 하지 않는다 (meshcore 패키지도 필요 없다 — 순수 표준 라이브러리).
"""
from __future__ import annotations

import math
import time

MESHCORE_MAX_CHANNEL_DATA = 163
ATAK_HEADER_BYTES = 11
ATAK_MAX_BODY_BYTES = MESHCORE_MAX_CHANNEL_DATA - ATAK_HEADER_BYTES  # 152
ATAK_PROTOCOL_VERSION = 0x01

# 개발 기간용 data_type (배포 전 MeshCore number_allocations 등록 값으로 교체)
DATA_TYPE_DEV = 0xFFFF
DATA_TYPE_MIN = 0x0001

CMD_SEND_CHANNEL_DATA = 0x3E
RESP_CHANNEL_DATA_RECV = 0x1B

PACKET_PLI = 0x01
PACKET_SOS = 0x02
PACKET_MARKER = 0x03
PACKET_MEDEVAC = 0x04
PACKET_TEXT = 0x05
PACKET_ACK = 0x06
PACKET_HEARTBEAT = 0x07
PACKET_TYPES = {
    'pli': PACKET_PLI, 'sos': PACKET_SOS, 'marker': PACKET_MARKER, 'medevac': PACKET_MEDEVAC,
    'text': PACKET_TEXT, 'ack': PACKET_ACK, 'heartbeat': PACKET_HEARTBEAT,
}
PACKET_KIND_BY_TYPE = {v: k for k, v in PACKET_TYPES.items()}

FLAGS_ACK_REQ = 0x01
FLAGS_PRIORITY = 0x02
FLAGS_RETX = 0x04
FLAGS_FROM_BRIDGE = 0x08

# ts_delta 기준 시각: 2026-01-01T00:00:00Z (UTC epoch 초)
TS_EPOCH_S = 1_767_225_600
TS_PERIOD_S = 1 << 24  # 16,777,216초 ≈ 194.18일
STALE_AFTER_MS = 10 * 60_000

DEDUP_CAPACITY = 512
DEDUP_TTL_S = 5 * 60

# ── 부록 A/B 고정 코드표 (ntds.ts · marks.ts · multicast.py 대조, PR #10 과 같은 값) ────────────
CONTACT_SYMBOLS: tuple[str | None, ...] = (
    None, 'inf', 'tank', 'rec', 'eng', 'art', 'ship', 'aircraft', 'helicopter', 'submarine', 'uav', 'missile',
)
CONTACT_SYMBOL_LABELS = ('(미상)', '보병', '전차', '정찰', '공병', '포병', '수상', '항공', '헬기', '수중', '무인기', '미사일')
MARKER_SYMBOLS: tuple[str, ...] = ('rp', 'lz', 'op', 'cp', 'obj', 'poi', 'obs', 'mine', 'ied', 'cas')
POSITION_STATES: tuple[str | None, ...] = (None, 'sos', 'injured', 'observing', 'ontask', 'nocomms')
AFFILIATIONS = ('friendly', 'enemy', 'neutral', 'unidentified')
SOS_URGENCIES = ('sos', 'medevac', 'contact', 'danger')
LINK_MODES = ('lte', 'mesh', 'bridge')
MEDEVAC_URGENCY_CODES = ('A', 'B', 'C', 'D', 'E')
MEDEVAC_EQUIPMENT_CODES = ('A', 'B', 'C', 'D')
MEDEVAC_SECURITY_CODES = ('N', 'P', 'E', 'X')
MEDEVAC_MARKING_CODES = ('A', 'B', 'C', 'D')
MEDEVAC_NATIONALITY_CODES = ('아군 군인', '아군 민간인', '비아군 군인', '비아군 민간인', '포로')


class CodecError(ValueError):
    """프레임·패킷 검사 실패. `code` 는 TS `CodecError.code` 와 같다."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


# ── 값 도우미 ─────────────────────────────────────────────────────────────────────────────────
def _js_round(value: float) -> int:
    """JS `Math.round` 와 같게 (0.5 는 +∞ 쪽) 반올림한다. 파이썬 round() 는 짝수 반올림이라 다르다."""
    return int(math.floor(value + 0.5))


def _int_in_range(value, low: int, high: int, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise CodecError('range', f'{field}: 숫자가 아닙니다')
    n = _js_round(value)
    if n < low or n > high:
        raise CodecError('range', f'{field} 범위 초과: {value} ({low}..{high})')
    return n


def _encode_lat(value) -> int:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or not -90 <= value <= 90:
        raise CodecError('range', f'lat 범위 초과: {value}')
    return _js_round(value * 1e7)


def _encode_lon(value) -> int:
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or not -180 <= value <= 180:
        raise CodecError('range', f'lon 범위 초과: {value}')
    return _js_round(value * 1e7)


def _encode_alt(value) -> int:
    return -32768 if value is None else _int_in_range(value, -32767, 32767, 'alt')


def _encode_heading(value) -> int:
    if value is None:
        return 0xFFFF
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        raise CodecError('range', 'heading: 숫자가 아닙니다')
    return int(_js_round(value) % 360 + 360) % 360


def _encode_speed(value) -> int:
    if value is None:
        return 0xFFFF
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or value < 0:
        raise CodecError('range', f'speed 범위 초과: {value}')
    n = _js_round(value * 100)
    if n > 0xFFFE:
        raise CodecError('range', f'speed 범위 초과: {value} (최대 655.34 m/s)')
    return n


def _encode_accuracy(value) -> int:
    if value is None:
        return 255
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or value < 0:
        raise CodecError('range', f'accuracy 범위 초과: {value}')
    return min(255, _js_round(value))


def _encode_pct(value, field: str) -> int:
    n = _int_in_range(value, 0, 255, field)
    if n != 255 and n > 100:
        raise CodecError('range', f'{field} 범위 초과: {value} (0..100 또는 255)')
    return n


def _decode_lat(raw: int) -> float:
    if raw < -900_000_000 or raw > 900_000_000:
        raise CodecError('range', f'lat 값이 범위 밖: {raw}')
    return raw / 1e7


def _decode_lon(raw: int) -> float:
    if raw < -1_800_000_000 or raw > 1_800_000_000:
        raise CodecError('range', f'lon 값이 범위 밖: {raw}')
    return raw / 1e7


def contact_symbol_code(symbol_id: str | None) -> int:
    if not symbol_id:
        return 0
    try:
        index = CONTACT_SYMBOLS.index(symbol_id)
    except ValueError:
        return 0
    return index if index > 0 else 0


def contact_symbol_from_code(code: int) -> str | None:
    return CONTACT_SYMBOLS[code] if 0 <= code < len(CONTACT_SYMBOLS) else None


def marker_symbol_code(icon: str | None) -> int:
    if not icon:
        return 0
    try:
        return MARKER_SYMBOLS.index(icon)
    except ValueError:
        return 0


def marker_symbol_from_code(code: int) -> str | None:
    return MARKER_SYMBOLS[code] if 0 <= code < len(MARKER_SYMBOLS) else None


def position_state_code(state: str | None) -> int:
    if not state:
        return 0
    try:
        index = POSITION_STATES.index(state)
    except ValueError:
        return 0
    return index if index > 0 else 0


def position_state_from_code(code: int) -> str | None:
    return POSITION_STATES[code] if 0 <= code < len(POSITION_STATES) else None


def affiliation_code(status: str | None) -> int:
    if not status:
        return 3
    if status in ('enemy', 'danger'):
        return 1
    try:
        return AFFILIATIONS.index(status)
    except ValueError:
        return 3


def affiliation_from_code(code: int) -> str | None:
    return AFFILIATIONS[code] if 0 <= code < len(AFFILIATIONS) else None


def companion_battery_pct_from_millivolts(mv) -> int:
    """3.3 V=0% ~ 4.2 V=100% 선형 매핑, 미상은 255 (TS 와 같은 식)."""
    if not isinstance(mv, (int, float)) or isinstance(mv, bool) or not math.isfinite(mv):
        return 255
    pct = _js_round(((mv - 3300) / (4200 - 3300)) * 100)
    return max(0, min(100, pct))


def utf8_truncate(text: str | None, max_bytes: int) -> bytes:
    """UTF-8 로 바꾼 뒤 max_bytes 경계에서 **문자를 깨지 않고** 자른다 (설계의 `*_len` 상한)."""
    raw = (text or '').encode('utf-8')
    if len(raw) <= max_bytes:
        return raw
    end = max_bytes
    # 첫 잘린 바이트가 앞 문자를 잇는 연속 바이트(10xxxxxx)이면 그 문자의 선두 바이트까지 되돌린다
    while end > 0 and (raw[end] & 0xC0) == 0x80:
        end -= 1
    return raw[:end]


# ── CRC-8/ATM: poly 0x07, init 0x00, xorout 0x00, 비반사 ───────────────────────────────────────
def crc8(*chunks: bytes) -> int:
    crc = 0
    for chunk in chunks:
        for byte in chunk:
            crc ^= byte
            for _ in range(8):
                crc = ((crc << 1) ^ 0x07) & 0xFF if crc & 0x80 else (crc << 1) & 0xFF
    return crc & 0xFF


# ── ts_delta (24비트, 2026-01-01T00:00:00Z 기준 경과 초 mod 2^24) ─────────────────────────────
def ts_delta_for_time(time_ms: float) -> int:
    sec = math.floor(time_ms / 1000)
    return (sec - TS_EPOCH_S) % TS_PERIOD_S


def restore_time_ms(ts_delta: int, now_ms: float) -> int:
    """수신 시각에 가장 가까운 값으로 절대 시각(ms)을 복원한다."""
    now_s = math.floor(now_ms / 1000)
    raw_s = TS_EPOCH_S + (ts_delta % TS_PERIOD_S)
    k = _js_round((now_s - raw_s) / TS_PERIOD_S)
    return (raw_s + k * TS_PERIOD_S) * 1000


# ── 공통 헤더 ────────────────────────────────────────────────────────────────────────────────
class FrameHeader:
    """Atak 프레임 헤더 11바이트 (ver/type/flags/sender_id/seq/ts_delta/crc8)."""

    __slots__ = ('ver', 'type', 'flags', 'sender_id', 'seq', 'ts_delta', 'crc8')

    def __init__(self, ver: int, type: int, flags: int, sender_id: int, seq: int, ts_delta: int, crc8: int):
        self.ver, self.type, self.flags = ver, type, flags
        self.sender_id, self.seq, self.ts_delta, self.crc8 = sender_id, seq, ts_delta, crc8

    @property
    def kind(self) -> str | None:
        return PACKET_KIND_BY_TYPE.get(self.type)

    def as_dict(self) -> dict:
        return {'ver': self.ver, 'type': self.type, 'flags': self.flags, 'sender_id': self.sender_id,
                'seq': self.seq, 'ts_delta': self.ts_delta, 'crc8': self.crc8}

    def __repr__(self) -> str:  # pragma: no cover - 디버그용
        return f'FrameHeader({self.as_dict()})'

    def __eq__(self, other) -> bool:
        return isinstance(other, FrameHeader) and self.as_dict() == other.as_dict()


class DecodedFrame:
    """디코드 결과: 헤더 + 복원 시각 + stale 여부 + 패킷."""

    __slots__ = ('header', 'time_ms', 'stale', 'packet')

    def __init__(self, header: FrameHeader, time_ms: int, stale: bool, packet: dict):
        self.header, self.time_ms, self.stale, self.packet = header, time_ms, stale, packet

    def __repr__(self) -> str:  # pragma: no cover - 디버그용
        return f'DecodedFrame({self.header!r}, time_ms={self.time_ms}, stale={self.stale}, packet={self.packet!r})'


# ── 본문 인코더 ──────────────────────────────────────────────────────────────────────────────
def _u16(value: int) -> bytes:
    return int(value & 0xFFFF).to_bytes(2, 'little')


def _i16(value: int) -> bytes:
    return int(value).to_bytes(2, 'little', signed=True)


def _i32(value: int) -> bytes:
    return int(value).to_bytes(4, 'little', signed=True)


def _u32(value: int) -> bytes:
    return int(value & 0xFFFFFFFF).to_bytes(4, 'little')


def _encode_body(packet: dict) -> bytes:
    kind = packet.get('kind')
    if kind == 'pli':
        lat, lon = _encode_lat(packet.get('lat')), _encode_lon(packet.get('lon'))
        return (_i32(lat) + _i32(lon) + _i16(_encode_alt(packet.get('alt')))
                + _u16(_encode_heading(packet.get('heading'))) + _u16(_encode_speed(packet.get('speed')))
                + bytes((_encode_accuracy(packet.get('accuracy')),
                         _int_in_range(packet.get('symbol', 0), 0, 255, 'symbol'),
                         _int_in_range(packet.get('state', 0), 0, 5, 'state'))))
    if kind == 'sos':
        text = utf8_truncate(packet.get('text'), 40)
        return (_i32(_encode_lat(packet.get('lat'))) + _i32(_encode_lon(packet.get('lon')))
                + bytes((_encode_accuracy(packet.get('accuracy')),
                         _int_in_range(packet.get('urgency', 0), 0, 3, 'urgency'),
                         len(text))) + text)
    if kind == 'marker':
        label = utf8_truncate(packet.get('label'), 24)
        return (bytes((_int_in_range(packet.get('affiliation', 3), 0, 3, 'affiliation'),
                       _int_in_range(packet.get('obj_class', 1), 1, 2, 'obj_class'),
                       _int_in_range(packet.get('symbol', 0), 0, 255, 'symbol'),
                       _int_in_range(packet.get('confidence', 100), 0, 100, 'confidence')))
                + _i32(_encode_lat(packet.get('lat'))) + _i32(_encode_lon(packet.get('lon')))
                + _i16(_encode_alt(packet.get('alt')))
                + _u16(_encode_heading(packet.get('heading'))) + _u16(_encode_speed(packet.get('speed')))
                + bytes((len(label),)) + label)
    if kind == 'medevac':
        urgency = packet.get('urgency') or ()
        if len(urgency) != 5:
            raise CodecError('range', 'urgency 는 5개(A..E)여야 합니다')
        remarks = utf8_truncate(packet.get('remarks'), 40)
        radio = utf8_truncate(packet.get('radio'), 16)
        return (_i32(_encode_lat(packet.get('lat'))) + _i32(_encode_lon(packet.get('lon')))
                + bytes(_int_in_range(u, 0, 255, f'urgency[{i}]') for i, u in enumerate(urgency))
                + bytes((_int_in_range(packet.get('equipment', 0), 0, 3, 'equipment'),
                         _int_in_range(packet.get('litter', 0), 0, 255, 'litter'),
                         _int_in_range(packet.get('ambulatory', 0), 0, 255, 'ambulatory'),
                         _int_in_range(packet.get('security', 0), 0, 3, 'security'),
                         _int_in_range(packet.get('marking', 0), 0, 3, 'marking'),
                         _int_in_range(packet.get('nationality', 0), 0, 5, 'nationality'),
                         len(remarks)))
                + remarks + bytes((len(radio),)) + radio)
    if kind == 'text':
        text = utf8_truncate(packet.get('text'), 120)
        pos = packet.get('pos')
        body = bytes((len(text),)) + text + bytes((1 if pos else 0,))
        if pos:
            body += _i32(_encode_lat(pos.get('lat'))) + _i32(_encode_lon(pos.get('lon')))
        return body
    if kind == 'ack':
        reason = utf8_truncate(packet.get('reason'), 32)
        return (bytes((_int_in_range(packet.get('ack_status', 0), 0, 2, 'ack_status'),))
                + _u16(_int_in_range(packet.get('ack_seq', 0), 0, 65535, 'ack_seq'))
                + _u16(_int_in_range(packet.get('ack_sender', 0), 0, 65535, 'ack_sender'))
                + bytes((len(reason),)) + reason)
    if kind == 'heartbeat':
        return (bytes((_encode_pct(packet.get('battery_pct', 255), 'battery_pct'),))
                + int(_int_in_range(packet.get('snr_x4', 0), -128, 127, 'snr_x4')).to_bytes(1, 'little', signed=True)
                + bytes((_int_in_range(packet.get('link_mode', 0), 0, 2, 'link_mode'),
                         _int_in_range(packet.get('hops', 0), 0, 255, 'hops'),
                         _int_in_range(packet.get('queue_len', 0), 0, 255, 'queue_len'),
                         _encode_pct(packet.get('companion_battery_pct', 255), 'companion_battery_pct'))))
    raise CodecError('type', f'알 수 없는 패킷 kind: {kind}')


# ── 본문 디코더 ──────────────────────────────────────────────────────────────────────────────
def _decode_body(type_code: int, body: bytes) -> dict:
    if type_code == PACKET_PLI:
        if len(body) != 17:
            raise CodecError('length', f'0x01 위치 본문은 17B 여야 합니다 (실제 {len(body)}B)')
        alt = int.from_bytes(body[8:10], 'little', signed=True)
        heading = int.from_bytes(body[10:12], 'little')
        speed = int.from_bytes(body[12:14], 'little')
        return {'kind': 'pli',
                'lat': _decode_lat(int.from_bytes(body[0:4], 'little', signed=True)),
                'lon': _decode_lon(int.from_bytes(body[4:8], 'little', signed=True)),
                'alt': None if alt == -32768 else alt,
                'heading': None if heading == 0xFFFF else heading,
                'speed': None if speed == 0xFFFF else speed / 100,
                'accuracy': None if body[14] == 255 else body[14],
                'symbol': body[15], 'state': body[16]}
    if type_code == PACKET_SOS:
        if len(body) < 11:
            raise CodecError('length', f'0x02 SOS 본문이 11B 보다 짧습니다 ({len(body)}B)')
        text_len = body[10]
        if text_len > 40 or len(body) != 11 + text_len:
            raise CodecError('length', f'0x02 SOS text_len({text_len})과 본문 길이({len(body)}B)가 맞지 않습니다')
        return {'kind': 'sos',
                'lat': _decode_lat(int.from_bytes(body[0:4], 'little', signed=True)),
                'lon': _decode_lon(int.from_bytes(body[4:8], 'little', signed=True)),
                'accuracy': None if body[8] == 255 else body[8],
                'urgency': body[9], 'text': body[11:11 + text_len].decode('utf-8', 'replace')}
    if type_code == PACKET_MARKER:
        if len(body) < 19:
            raise CodecError('length', f'0x03 마커 본문이 19B 보다 짧습니다 ({len(body)}B)')
        label_len = body[18]
        if label_len > 24 or len(body) != 19 + label_len:
            raise CodecError('length', f'0x03 마커 label_len({label_len})과 본문 길이({len(body)}B)가 맞지 않습니다')
        alt = int.from_bytes(body[12:14], 'little', signed=True)
        heading = int.from_bytes(body[14:16], 'little')
        speed = int.from_bytes(body[16:18], 'little')
        return {'kind': 'marker',
                'affiliation': body[0], 'obj_class': body[1], 'symbol': body[2], 'confidence': body[3],
                'lat': _decode_lat(int.from_bytes(body[4:8], 'little', signed=True)),
                'lon': _decode_lon(int.from_bytes(body[8:12], 'little', signed=True)),
                'alt': None if alt == -32768 else alt,
                'heading': None if heading == 0xFFFF else heading,
                'speed': None if speed == 0xFFFF else speed / 100,
                'label': body[19:19 + label_len].decode('utf-8', 'replace')}
    if type_code == PACKET_MEDEVAC:
        if len(body) < 21:
            raise CodecError('length', f'0x04 MEDEVAC 본문이 21B 보다 짧습니다 ({len(body)}B)')
        remarks_len = body[19]
        if remarks_len > 40:
            raise CodecError('length', f'0x04 MEDEVAC remarks_len 범위 초과: {remarks_len}')
        radio_len_at = 20 + remarks_len
        if len(body) < radio_len_at + 1:
            raise CodecError('length', '0x04 MEDEVAC radio_len 위치가 본문을 넘습니다')
        radio_len = body[radio_len_at]
        if radio_len > 16:
            raise CodecError('length', f'0x04 MEDEVAC radio_len 범위 초과: {radio_len}')
        if len(body) != radio_len_at + 1 + radio_len:
            raise CodecError('length', f'0x04 MEDEVAC 본문 길이({len(body)}B)가 remarks({remarks_len})·radio({radio_len})와 맞지 않습니다')
        return {'kind': 'medevac',
                'lat': _decode_lat(int.from_bytes(body[0:4], 'little', signed=True)),
                'lon': _decode_lon(int.from_bytes(body[4:8], 'little', signed=True)),
                'urgency': list(body[8:13]),
                'equipment': body[13], 'litter': body[14], 'ambulatory': body[15],
                'security': body[16], 'marking': body[17], 'nationality': body[18],
                'remarks': body[20:20 + remarks_len].decode('utf-8', 'replace'),
                'radio': body[radio_len_at + 1:radio_len_at + 1 + radio_len].decode('utf-8', 'replace')}
    if type_code == PACKET_TEXT:
        if len(body) < 2:
            raise CodecError('length', f'0x05 텍스트 본문이 2B 보다 짧습니다 ({len(body)}B)')
        text_len = body[0]
        if text_len > 120:
            raise CodecError('length', f'0x05 텍스트 text_len 범위 초과: {text_len}')
        flag_at = 1 + text_len
        if len(body) < flag_at + 1:
            raise CodecError('length', '0x05 텍스트 has_pos 위치가 본문을 넘습니다')
        has_pos = body[flag_at]
        if has_pos not in (0, 1):
            raise CodecError('range', f'0x05 텍스트 has_pos 값이 잘못됨: {has_pos}')
        if len(body) != flag_at + 1 + (8 if has_pos == 1 else 0):
            raise CodecError('length', f'0x05 텍스트 본문 길이({len(body)}B)가 text_len({text_len})·has_pos({has_pos})와 맞지 않습니다')
        pos = None
        if has_pos == 1:
            pos = {'lat': _decode_lat(int.from_bytes(body[flag_at + 1:flag_at + 5], 'little', signed=True)),
                   'lon': _decode_lon(int.from_bytes(body[flag_at + 5:flag_at + 9], 'little', signed=True))}
        return {'kind': 'text', 'text': body[1:1 + text_len].decode('utf-8', 'replace'), 'pos': pos}
    if type_code == PACKET_ACK:
        if len(body) < 6:
            raise CodecError('length', f'0x06 ACK 본문이 6B 보다 짧습니다 ({len(body)}B)')
        reason_len = body[5]
        if reason_len > 32 or len(body) != 6 + reason_len:
            raise CodecError('length', f'0x06 ACK reason_len({reason_len})과 본문 길이({len(body)}B)가 맞지 않습니다')
        return {'kind': 'ack', 'ack_status': body[0],
                'ack_seq': int.from_bytes(body[1:3], 'little'),
                'ack_sender': int.from_bytes(body[3:5], 'little'),
                'reason': body[6:6 + reason_len].decode('utf-8', 'replace')}
    if type_code == PACKET_HEARTBEAT:
        if len(body) != 6:
            raise CodecError('length', f'0x07 하트비트 본문은 6B 여야 합니다 (실제 {len(body)}B)')
        return {'kind': 'heartbeat', 'battery_pct': body[0],
                'snr_x4': int.from_bytes(body[1:2], 'little', signed=True),
                'link_mode': body[2], 'hops': body[3], 'queue_len': body[4],
                'companion_battery_pct': body[5]}
    raise CodecError('type', f'정의되지 않은 패킷 타입: 0x{type_code:02x}')


# ── 프레임(헤더 11B + 본문) ──────────────────────────────────────────────────────────────────
def encode_atak_frame(type_code: int, body: bytes, *, sender_id: int, seq: int, flags: int = 0,
                      time_ms: float | None = None, ts_delta: int | None = None) -> bytes:
    """저수준: 타입 코드와 본문 바이트로 Atak 프레임(≤163B)을 만든다."""
    if type_code not in PACKET_KIND_BY_TYPE:
        raise CodecError('type', f'정의되지 않은 패킷 타입: {type_code}')
    if len(body) > ATAK_MAX_BODY_BYTES:
        raise CodecError('too_large', f'본문이 {len(body)}B — 상한 초과 (본문 ≤ {ATAK_MAX_BODY_BYTES}B, 전체 ≤ {MESHCORE_MAX_CHANNEL_DATA}B)')
    total = ATAK_HEADER_BYTES + len(body)
    if total > MESHCORE_MAX_CHANNEL_DATA:
        raise CodecError('too_large', f'프레임이 {total}B — 상한 {MESHCORE_MAX_CHANNEL_DATA}B 초과')
    sender = _int_in_range(sender_id, 0, 0xFFFF, 'sender_id')
    seq_n = _int_in_range(seq, 0, 0xFFFF, 'seq')
    flag_bits = int(flags) & 0xFF
    # 설계 4.5/5.3: SOS·MEDEVAC 은 항상 ACK_REQ=1, ACK 자체는 ACK_REQ=0 (ACK의 ACK 금지)
    if type_code in (PACKET_SOS, PACKET_MEDEVAC):
        flag_bits |= FLAGS_ACK_REQ
    if type_code == PACKET_ACK:
        flag_bits &= ~FLAGS_ACK_REQ
    if ts_delta is None:
        ts = ts_delta_for_time(time.time() * 1000 if time_ms is None else time_ms)
    else:
        ts = _int_in_range(ts_delta, 0, TS_PERIOD_S - 1, 'ts_delta')
    out = bytearray(total)
    out[0] = ATAK_PROTOCOL_VERSION
    out[1] = type_code
    out[2] = flag_bits
    out[3:5] = _u16(sender)
    out[5:7] = _u16(seq_n)
    out[7:10] = (ts & 0xFFFFFF).to_bytes(3, 'little')
    out[ATAK_HEADER_BYTES:] = body
    out[10] = crc8(bytes(out[:10]), body)
    return bytes(out)


def encode_packet(packet: dict, *, sender_id: int, seq: int, flags: int = 0,
                  time_ms: float | None = None, ts_delta: int | None = None) -> bytes:
    """패킷 dict → Atak 프레임 바이트 (헤더 포함, ≤163B)."""
    kind = packet.get('kind')
    type_code = PACKET_TYPES.get(kind)
    if type_code is None:
        raise CodecError('type', f'알 수 없는 패킷 kind: {kind}')
    return encode_atak_frame(type_code, _encode_body(packet), sender_id=sender_id, seq=seq, flags=flags,
                             time_ms=time_ms, ts_delta=ts_delta)


def decode_packet(data: bytes, now_ms: float | None = None) -> DecodedFrame:
    """Atak 프레임 바이트 → 헤더 + 패킷. ver/type/길이/CRC 검사 실패는 CodecError."""
    if now_ms is None:
        now_ms = time.time() * 1000
    view = bytes(data)
    if len(view) < ATAK_HEADER_BYTES + 1:
        raise CodecError('too_short', f'Atak 프레임이 너무 짧습니다 ({len(view)}B < {ATAK_HEADER_BYTES + 1}B)')
    if len(view) > MESHCORE_MAX_CHANNEL_DATA:
        raise CodecError('too_large', f'Atak 프레임이 {len(view)}B — 상한 {MESHCORE_MAX_CHANNEL_DATA}B 초과')
    if view[0] != ATAK_PROTOCOL_VERSION:
        raise CodecError('version', f'지원하지 않는 프로토콜 버전: 0x{view[0]:02x}')
    type_code = view[1]
    if type_code not in PACKET_KIND_BY_TYPE:
        raise CodecError('type', f'정의되지 않은 패킷 타입: 0x{type_code:02x}')
    body = view[ATAK_HEADER_BYTES:]
    expected = crc8(view[:10], body)
    if expected != view[10]:
        raise CodecError('crc', f'CRC-8 불일치: 계산 0x{expected:02x}, 프레임 0x{view[10]:02x}')
    packet = _decode_body(type_code, body)
    header = FrameHeader(ver=view[0], type=type_code, flags=view[2],
                         sender_id=int.from_bytes(view[3:5], 'little'),
                         seq=int.from_bytes(view[5:7], 'little'),
                         ts_delta=int.from_bytes(view[7:10], 'little'), crc8=view[10])
    time_ms = restore_time_ms(header.ts_delta, now_ms)
    return DecodedFrame(header=header, time_ms=time_ms, stale=(now_ms - time_ms) > STALE_AFTER_MS, packet=packet)


# ── MeshCore 0x3E / 0x1B 프레이밍 ────────────────────────────────────────────────────────────
def encode_channel_data_command(*, channel_idx: int, payload: bytes, data_type: int = DATA_TYPE_DEV) -> bytes:
    """0x3E CMD_SEND_CHANNEL_DATA — `0x3E | channel_idx | path_len(0xFF) | data_type(u16LE) | payload`.

    v1 은 항상 플러드(경로 바이트 없음). 채널 0(공개 채널)으로는 보내지 않는다.
    """
    channel = _int_in_range(channel_idx, 0, 255, 'channel_idx')
    if channel == 0:
        raise CodecError('channel', '채널 0은 공개 채널입니다 — 0x3E를 0번으로 보내지 않습니다')
    if not isinstance(data_type, int) or isinstance(data_type, bool) or not DATA_TYPE_MIN <= data_type <= 0xFFFF:
        raise CodecError('data_type', f'data_type 이 범위 밖입니다: 0x{int(data_type):04x} (0x0001..0xFFFF, 0x0000 금지)')
    payload = bytes(payload)
    if not payload:
        raise CodecError('empty', 'payload 가 비어 있습니다')
    if len(payload) > MESHCORE_MAX_CHANNEL_DATA:
        raise CodecError('too_large', f'채널 데이터 payload 가 {len(payload)}B — 상한 {MESHCORE_MAX_CHANNEL_DATA}B 초과 '
                                      '(166B 이상은 라디오에서 영구 실패하므로 재시도 금지)')
    return bytes((CMD_SEND_CHANNEL_DATA, channel, 0xFF)) + _u16(data_type) + payload


def decode_channel_data_command(data: bytes) -> dict:
    """0x3E 송신 프레임 파서 (왕복 검증·모의 노드용)."""
    view = bytes(data)
    if len(view) < 5:
        raise CodecError('too_short', f'0x3E 프레임이 너무 짧습니다 ({len(view)}B)')
    if view[0] != CMD_SEND_CHANNEL_DATA:
        raise CodecError('type', f'0x3E 프레임이 아닙니다: 0x{view[0]:02x}')
    channel_idx, path_len = view[1], view[2]
    if path_len == 0xFF:
        path, cursor = b'', 3
    else:
        hops, hash_size = path_len & 0x3F, (path_len >> 6) + 1
        path_bytes = hops * hash_size
        if len(view) < 3 + path_bytes + 2:
            raise CodecError('length', '0x3E path 길이가 프레임을 넘습니다')
        path, cursor = view[3:3 + path_bytes], 3 + path_bytes
    data_type = int.from_bytes(view[cursor:cursor + 2], 'little')
    if data_type == 0:
        raise CodecError('data_type', 'data_type 0x0000 은 금지입니다')
    payload = view[cursor + 2:]
    if not payload:
        raise CodecError('length', '0x3E payload 가 비어 있습니다')
    if len(payload) > MESHCORE_MAX_CHANNEL_DATA:
        raise CodecError('too_large', f'0x3E payload {len(payload)}B > {MESHCORE_MAX_CHANNEL_DATA}B')
    return {'channel_idx': channel_idx, 'path_len': path_len, 'path': path, 'data_type': data_type, 'payload': payload}


def decode_channel_data_recv(data: bytes) -> dict:
    """0x1B RESP_CODE_CHANNEL_DATA_RECV — 9B 헤더 + payload.

        [0x1B, snr(i8), reserved 2B, channel(1B), path_len(1B), data_type(u16LE), data_len(1B), payload]
    """
    view = bytes(data)
    if len(view) < 9:
        raise CodecError('too_short', f'0x1B 프레임이 9B 보다 짧습니다 ({len(view)}B)')
    if view[0] != RESP_CHANNEL_DATA_RECV:
        raise CodecError('type', f'0x1B 프레임이 아닙니다: 0x{view[0]:02x}')
    snr_x4 = int.from_bytes(view[1:2], 'little', signed=True)
    channel_idx, path_len = view[4], view[5]
    data_type = int.from_bytes(view[6:8], 'little')
    data_len = view[8]
    if data_type == 0:
        raise CodecError('data_type', 'data_type 0x0000 은 금지입니다')
    if data_len > MESHCORE_MAX_CHANNEL_DATA:
        raise CodecError('too_large', f'0x1B data_len {data_len}B > {MESHCORE_MAX_CHANNEL_DATA}B')
    if len(view) != 9 + data_len:
        raise CodecError('length', f'0x1B data_len({data_len})과 프레임 길이({len(view)}B)가 맞지 않습니다')
    return {'snr_x4': snr_x4, 'snr_db': snr_x4 / 4, 'channel_idx': channel_idx, 'path_len': path_len,
            'path_hash_mode': None if path_len == 0xFF else path_len >> 6,
            'hops': 0 if path_len == 0xFF else path_len & 0x3F,
            'data_type': data_type, 'data_len': data_len, 'payload': view[9:9 + data_len]}


def encode_channel_data_recv(*, channel_idx: int, payload: bytes, snr_x4: int | None = None,
                             snr_db: float | None = None, path_len: int = 0xFF,
                             data_type: int = DATA_TYPE_DEV) -> bytes:
    """0x1B 수신 프레임 생성 — 모의 노드/테스트용 (실제 수신은 Companion 이 보낸다)."""
    if snr_x4 is None:
        snr_x4 = _int_in_range((snr_db or 0) * 4, -128, 127, 'snr_db')
    snr_x4 = _int_in_range(snr_x4, -128, 127, 'snr_x4')
    channel = _int_in_range(channel_idx, 0, 255, 'channel_idx')
    path = _int_in_range(path_len, 0, 255, 'path_len')
    if not isinstance(data_type, int) or isinstance(data_type, bool) or not DATA_TYPE_MIN <= data_type <= 0xFFFF:
        raise CodecError('data_type', f'data_type 이 범위 밖입니다: 0x{int(data_type):04x}')
    payload = bytes(payload)
    if len(payload) > MESHCORE_MAX_CHANNEL_DATA:
        raise CodecError('too_large', f'0x1B payload 가 {len(payload)}B — 상한 {MESHCORE_MAX_CHANNEL_DATA}B 초과')
    return (bytes((RESP_CHANNEL_DATA_RECV,)) + int(snr_x4).to_bytes(1, 'little', signed=True)
            + b'\x00\x00' + bytes((channel, path)) + _u16(data_type) + bytes((len(payload),)) + payload)


# ── (sender_id, seq) 중복 제거: LRU 512 / TTL 5분 ───────────────────────────────────────────
def dedup_key(sender_id: int, seq: int) -> int:
    """패킷 키 = (sender_id << 16) | seq (32비트)."""
    return ((sender_id & 0xFFFF) << 16) | (seq & 0xFFFF)


class DuplicateFilter:
    """이미 본 `(sender_id, seq)` 를 폐기한다. Map 삽입 순서가 곧 LRU 순서 (TS 구현과 같은 규칙).

    TTL 기산점은 **처음 본 시각**이라, 재전송으로 중복 처리돼도 수명이 늘어나지 않는다.
    """

    def __init__(self, capacity: int = DEDUP_CAPACITY, ttl_s: float = DEDUP_TTL_S):
        self.capacity = capacity
        self.ttl_s = ttl_s
        self._entries: dict[int, float] = {}

    @property
    def size(self) -> int:
        return len(self._entries)

    def is_duplicate(self, sender_id: int, seq: int, now: float | None = None) -> bool:
        """True 면 이미 본 패킷(폐기), False 면 새 패킷(기록한다)."""
        if now is None:
            now = time.time()
        key = dedup_key(sender_id, seq)
        seen_at = self._entries.pop(key, None)
        if seen_at is not None and now - seen_at < self.ttl_s:
            self._entries[key] = seen_at  # LRU 최근 사용으로 올림 (TTL 기산점은 처음 본 시각)
            return True
        if len(self._entries) >= self.capacity:
            # 먼저 만료된 항목을 걷어내고, 그래도 자리가 없으면 가장 오래 안 쓴 항목을 축출
            for k in [k for k, seen in self._entries.items() if now - seen >= self.ttl_s]:
                if len(self._entries) < self.capacity:
                    break
                del self._entries[k]
            while len(self._entries) >= self.capacity:
                oldest = next(iter(self._entries))
                del self._entries[oldest]
        self._entries[key] = now
        return False

    def clear(self) -> None:
        self._entries.clear()
