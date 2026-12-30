"""MeshCore 바이너리 코덱(파이썬) 단위테스트 — PR #10 의 `app/tests/meshcoreCodec.test.ts` 와 같은 벡터.

골든 벡터 3개(0x01/0x06/0x07)는 TS 코덱이 만든 바이트열과 **한 바이트도 달라선 안 된다** (PR #10 본문).
"""
import time

import pytest

from gateway import meshcore_codec as c

T0 = 1_767_225_600_000 + 10_000  # 2026-01-01T00:00:10Z (ms) → ts_delta 10
META = {'sender_id': 10, 'seq': 7, 'flags': 0, 'time_ms': T0}


def hexs(data: bytes) -> str:
    return ' '.join(f'{b:02x}' for b in bytes(data))


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 1. 골든 벡터 (PR #10 과 바이트 단위 일치)
# ═════════════════════════════════════════════════════════════════════════════════════════════
def test_golden_vector_pli_matches_pr10():
    frame = c.encode_packet(
        {'kind': 'pli', 'lat': 37.5134, 'lon': 126.9404, 'alt': 42, 'heading': 90, 'speed': 1.5,
         'accuracy': 5, 'symbol': 1, 'state': 1},
        sender_id=10, seq=7, flags=0, time_ms=T0)
    assert hexs(frame) == '01 01 00 0a 00 07 00 0a 00 00 b1 30 17 5c 16 60 91 a9 4b 2a 00 5a 00 96 00 05 01 01'
    assert len(frame) == 28
    decoded = c.decode_packet(frame, T0)
    assert decoded.packet['kind'] == 'pli'
    assert abs(decoded.packet['lat'] - 37.5134) < 1e-9
    assert abs(decoded.packet['lon'] - 126.9404) < 1e-9
    assert decoded.time_ms == T0


def test_golden_vector_ack_matches_pr10():
    frame = c.encode_packet({'kind': 'ack', 'ack_status': 1, 'ack_seq': 7, 'ack_sender': 10, 'reason': 'ok'},
                            sender_id=0, seq=8, flags=0, time_ms=T0)
    assert hexs(frame) == '01 06 00 00 00 08 00 0a 00 00 5f 01 07 00 0a 00 02 6f 6b'
    assert len(frame) == 19


def test_golden_vector_heartbeat_matches_pr10():
    frame = c.encode_packet({'kind': 'heartbeat', 'battery_pct': 87, 'snr_x4': -20, 'link_mode': 1,
                             'hops': 2, 'queue_len': 3, 'companion_battery_pct': 78},
                            sender_id=10, seq=9, time_ms=T0)
    assert hexs(frame) == '01 07 00 0a 00 09 00 0a 00 00 cf 57 ec 01 02 03 4e'
    assert len(frame) == 17


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 2. CRC-8 · ts_delta · 공통 헤더
# ═════════════════════════════════════════════════════════════════════════════════════════════
def test_crc8_atm_check_value():
    assert c.crc8(b'123456789') == 0xF4
    data = b'123456789'
    assert c.crc8(data[:4], data[4:]) == 0xF4
    assert c.crc8(b'') == 0


def test_ts_delta_and_restore():
    assert c.TS_EPOCH_S == 1_767_225_600
    assert c.TS_PERIOD_S == 2 ** 24
    assert c.ts_delta_for_time(1_767_225_600_000) == 0
    assert c.ts_delta_for_time(1_767_225_600_000 + 123_456_000) == 123_456
    assert c.ts_delta_for_time(1_767_225_600_000 + c.TS_PERIOD_S * 1000) == 0
    assert c.ts_delta_for_time(1_767_225_600_000 + (c.TS_PERIOD_S + 5) * 1000) == 5
    assert c.ts_delta_for_time(1_767_225_600_000 - 10_000) == c.TS_PERIOD_S - 10

    t = 1_767_225_600_000 + 5 * c.TS_PERIOD_S * 1000 + 777_000
    assert c.restore_time_ms(c.ts_delta_for_time(t), t + 30_000) == t
    period = c.TS_EPOCH_S * 1000 + c.TS_PERIOD_S * 1000
    assert c.restore_time_ms(0, period) == period


def test_header_round_trip_and_stale():
    packet = {'kind': 'pli', 'lat': 37.5, 'lon': 127.25, 'alt': 10, 'heading': 180, 'speed': 2.5,
              'accuracy': 8, 'symbol': 2, 'state': 1}
    frame = c.encode_packet(packet, sender_id=0x1234, seq=0xABCD,
                            flags=c.FLAGS_PRIORITY | c.FLAGS_RETX, time_ms=T0)
    assert frame[0] == 0x01 and frame[1] == c.PACKET_PLI
    assert frame[2] == c.FLAGS_PRIORITY | c.FLAGS_RETX
    assert frame[3:5] == b'\x34\x12' and frame[5:7] == b'\xcd\xab'
    assert frame[7:10] == b'\x0a\x00\x00'
    assert frame[10] == c.crc8(frame[:10], frame[11:])
    decoded = c.decode_packet(frame, T0 + 60_000)
    assert decoded.header.as_dict() == {'ver': 1, 'type': c.PACKET_PLI,
                                        'flags': c.FLAGS_PRIORITY | c.FLAGS_RETX, 'sender_id': 0x1234,
                                        'seq': 0xABCD, 'ts_delta': 10, 'crc8': frame[10]}
    assert decoded.time_ms == T0
    assert decoded.stale is False
    assert decoded.packet == packet

    assert c.STALE_AFTER_MS == 10 * 60_000
    hb = c.encode_packet({'kind': 'heartbeat', 'battery_pct': 50, 'snr_x4': 0, 'link_mode': 0, 'hops': 0,
                          'queue_len': 0, 'companion_battery_pct': 50}, sender_id=1, seq=1, time_ms=T0)
    assert c.decode_packet(hb, T0 + c.STALE_AFTER_MS).stale is False
    assert c.decode_packet(hb, T0 + c.STALE_AFTER_MS + 1000).stale is True


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 3. 7종 패킷 round-trip · 최대 크기
# ═════════════════════════════════════════════════════════════════════════════════════════════
def test_pli_round_trip_and_sentinels():
    packet = {'kind': 'pli', 'lat': 37.5, 'lon': 127.25, 'alt': 42, 'heading': 90, 'speed': 1.5,
              'accuracy': 5, 'symbol': 1, 'state': 1}
    frame = c.encode_packet(packet, **META)
    assert len(frame) == 28 and frame[1] == 0x01
    assert c.decode_packet(frame, T0).packet == packet

    unknown = {'kind': 'pli', 'lat': -33.8688, 'lon': -151.2093, 'alt': None, 'heading': None,
               'speed': None, 'accuracy': None, 'symbol': 0, 'state': 5}
    back = c.decode_packet(c.encode_packet(unknown, **META), T0).packet
    assert (back['alt'], back['heading'], back['speed'], back['accuracy']) == (None, None, None, None)
    assert back['state'] == 5 and abs(back['lat'] + 33.8688) < 1e-7

    norm = c.decode_packet(c.encode_packet({**packet, 'heading': 360, 'speed': 655.34, 'accuracy': 300}, **META), T0).packet
    assert norm['heading'] == 0 and norm['speed'] == 655.34 and norm['accuracy'] is None
    with pytest.raises(c.CodecError) as err:
        c.encode_packet({**packet, 'speed': 655.35}, **META)
    assert err.value.code == 'range'
    for bad in ({'lat': 91}, {'state': 6}, {'symbol': 256}):
        with pytest.raises(c.CodecError) as err:
            c.encode_packet({**packet, **bad}, **META)
        assert err.value.code == 'range'


def test_sos_round_trip_and_truncation():
    base = {'kind': 'sos', 'lat': 37.5, 'lon': 127.25, 'accuracy': 10, 'urgency': 0, 'text': ''}
    frame = c.encode_packet(base, **META)
    assert len(frame) == 22 and frame[1] == 0x02
    assert c.decode_packet(frame, T0).header.flags & c.FLAGS_ACK_REQ  # SOS 는 항상 ACK_REQ
    assert c.decode_packet(frame, T0).packet == base

    max_frame = c.encode_packet({**base, 'text': 'A' * 40, 'urgency': 3}, **META)
    assert len(max_frame) == 62
    assert c.decode_packet(max_frame, T0).packet == {**base, 'text': 'A' * 40, 'urgency': 3}

    ko = c.decode_packet(c.encode_packet({**base, 'text': '가' * 20}, **META), T0).packet
    assert ko['text'] == '가' * 13  # 60B → 40B 경계에서 문자를 깨지 않고 자른다
    assert len(ko['text'].encode()) == 39

    with pytest.raises(c.CodecError) as err:
        c.encode_packet({**base, 'urgency': 4}, **META)
    assert err.value.code == 'range'


def test_marker_round_trip_and_truncation():
    base = {'kind': 'marker', 'affiliation': 1, 'obj_class': 2, 'symbol': 3, 'confidence': 80,
            'lat': 37.5, 'lon': 127.25, 'alt': 12, 'heading': 270, 'speed': 0.5, 'label': ''}
    frame = c.encode_packet(base, **META)
    assert len(frame) == 30 and frame[1] == 0x03
    assert c.decode_packet(frame, T0).header.flags & c.FLAGS_ACK_REQ == 0  # 마커는 ACK 대상 아님
    assert c.decode_packet(frame, T0).packet == base

    max_frame = c.encode_packet({**base, 'obj_class': 1, 'symbol': 1, 'label': 'B' * 24,
                                 'alt': None, 'heading': None, 'speed': None}, **META)
    assert len(max_frame) == 54
    assert c.decode_packet(max_frame, T0).packet['label'] == 'B' * 24

    ko = c.decode_packet(c.encode_packet({**base, 'label': '가나다라마바사아자'}, **META), T0).packet
    assert ko['label'] == '가나다라마바사아'  # 27B → 24B(8자)

    for bad in ({'confidence': 101}, {'obj_class': 0}, {'affiliation': 4}):
        with pytest.raises(c.CodecError) as err:
            c.encode_packet({**base, **bad}, **META)
        assert err.value.code == 'range'


def test_medevac_round_trip_and_truncation():
    base = {'kind': 'medevac', 'lat': 37.5, 'lon': 127.25, 'urgency': [1, 2, 0, 0, 0],
            'equipment': 1, 'litter': 2, 'ambulatory': 1, 'security': 0, 'marking': 3,
            'nationality': 0, 'remarks': '', 'radio': ''}
    frame = c.encode_packet(base, **META)
    assert len(frame) == 32 and frame[1] == 0x04
    assert c.decode_packet(frame, T0).header.flags & c.FLAGS_ACK_REQ
    assert c.decode_packet(frame, T0).packet == base

    max_frame = c.encode_packet({**base, 'remarks': 'R' * 40, 'radio': 'F' * 16,
                                 'urgency': [255, 0, 1, 2, 3], 'nationality': 5}, **META)
    assert len(max_frame) == 88
    back = c.decode_packet(max_frame, T0).packet
    assert back['urgency'] == [255, 0, 1, 2, 3] and back['nationality'] == 5

    ko = c.decode_packet(c.encode_packet({**base, 'remarks': '가' * 14, 'radio': '가' * 8}, **META), T0).packet
    assert ko['remarks'] == '가' * 13  # 42B → 39B
    assert ko['radio'] == '가' * 5     # 24B → 15B

    with pytest.raises(c.CodecError) as err:
        c.encode_packet({**base, 'urgency': [1, 2, 3, 4]}, **META)
    assert err.value.code == 'range'
    with pytest.raises(c.CodecError) as err:
        c.encode_packet({**base, 'nationality': 6}, **META)
    assert err.value.code == 'range'


def test_text_round_trip_and_truncation():
    min_frame = c.encode_packet({'kind': 'text', 'text': '', 'pos': None}, **META)
    assert len(min_frame) == 13 and min_frame[1] == 0x05
    assert c.decode_packet(min_frame, T0).packet == {'kind': 'text', 'text': '', 'pos': None}

    with_pos = {'kind': 'text', 'text': '전진하라', 'pos': {'lat': 37.5, 'lon': 127.25}}
    frame = c.encode_packet(with_pos, **META)
    assert len(frame) == 11 + 1 + 12 + 1 + 8
    assert c.decode_packet(frame, T0).packet == with_pos

    max_frame = c.encode_packet({'kind': 'text', 'text': 'C' * 120, 'pos': {'lat': -12.5, 'lon': -77.5}}, **META)
    assert len(max_frame) == 141
    assert len(c.encode_packet({'kind': 'text', 'text': 'C' * 120, 'pos': None}, **META)) == 133

    ko = c.decode_packet(c.encode_packet({'kind': 'text', 'text': '가' * 50, 'pos': None}, **META), T0).packet
    assert ko['text'] == '가' * 40 and len(ko['text'].encode()) == 120


def test_ack_round_trip_and_flags():
    base = {'kind': 'ack', 'ack_status': 1, 'ack_seq': 60000, 'ack_sender': 10, 'reason': ''}
    frame = c.encode_packet(base, sender_id=10, seq=7, flags=c.FLAGS_ACK_REQ | c.FLAGS_RETX, time_ms=T0)
    assert len(frame) == 17 and frame[1] == 0x06
    assert c.decode_packet(frame, T0).header.flags & c.FLAGS_ACK_REQ == 0  # ACK 의 ACK 금지
    assert c.decode_packet(frame, T0).header.flags & c.FLAGS_RETX
    assert c.decode_packet(frame, T0).packet == base

    max_frame = c.encode_packet({**base, 'ack_status': 2, 'reason': 'D' * 32}, **META)
    assert len(max_frame) == 49
    ko = c.decode_packet(c.encode_packet({**base, 'reason': '사유' * 20}, **META), T0).packet
    assert ko['reason'] == '사유' * 5  # 120B → 30B(10자)

    with pytest.raises(c.CodecError) as err:
        c.encode_packet({**base, 'ack_status': 3}, **META)
    assert err.value.code == 'range'


def test_heartbeat_round_trip():
    packet = {'kind': 'heartbeat', 'battery_pct': 87, 'snr_x4': -20, 'link_mode': 1, 'hops': 2,
              'queue_len': 3, 'companion_battery_pct': 78}
    frame = c.encode_packet(packet, **META)
    assert len(frame) == 17 and frame[1] == 0x07
    assert c.decode_packet(frame, T0).packet == packet

    unknown = {'kind': 'heartbeat', 'battery_pct': 255, 'snr_x4': 127, 'link_mode': 2, 'hops': 255,
               'queue_len': 255, 'companion_battery_pct': 255}
    assert c.decode_packet(c.encode_packet(unknown, **META), T0).packet == unknown

    for bad in ({'battery_pct': 101}, {'snr_x4': 128}, {'link_mode': 3}):
        with pytest.raises(c.CodecError) as err:
            c.encode_packet({**packet, **bad}, **META)
        assert err.value.code == 'range'


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 4. 163B 상한 · 손상 프레임 거부
# ═════════════════════════════════════════════════════════════════════════════════════════════
def test_body_limit_163_bytes():
    assert c.ATAK_HEADER_BYTES == 11
    assert c.ATAK_MAX_BODY_BYTES == 152
    assert c.MESHCORE_MAX_CHANNEL_DATA == 163
    ok = c.encode_atak_frame(c.PACKET_TEXT, b'\x00' * 152, **META)
    assert len(ok) == 163
    assert ok[10] == c.crc8(ok[:10], ok[11:])
    with pytest.raises(c.CodecError) as err:
        c.encode_atak_frame(c.PACKET_TEXT, b'\x00' * 153, **META)
    assert err.value.code == 'too_large'
    # 7종 패킷 인코더가 만드는 최대 프레임은 모두 163B 안 (가장 큰 0x05 = 141B)
    biggest = c.encode_packet({'kind': 'text', 'text': 'X' * 1000, 'pos': {'lat': 37.5, 'lon': 127.25}}, **META)
    assert len(biggest) == 141


def test_corrupt_crc_rejected():
    frame = bytearray(c.encode_packet({'kind': 'pli', 'lat': 37.5, 'lon': 127.25, 'alt': 10, 'heading': 90,
                                       'speed': 1, 'accuracy': 5, 'symbol': 1, 'state': 1}, **META))
    for index in (15, 3, 10):  # 본문 · sender_id · crc 바이트 변조
        bad = bytearray(frame)
        bad[index] ^= 0x01 if index == 10 else 0xFF
        with pytest.raises(c.CodecError) as err:
            c.decode_packet(bytes(bad), T0)
        assert err.value.code == 'crc'


def test_bad_version_type_and_short_frames():
    frame = bytearray(c.encode_packet({'kind': 'pli', 'lat': 37.5, 'lon': 127.25, 'alt': None, 'heading': None,
                                       'speed': None, 'accuracy': None, 'symbol': 0, 'state': 0}, **META))
    bad_version = bytearray(frame)
    bad_version[0] = 0x02
    with pytest.raises(c.CodecError) as err:
        c.decode_packet(bytes(bad_version), T0)
    assert err.value.code == 'version'
    for value in (0x09, 0x00):
        bad_type = bytearray(frame)
        bad_type[1] = value
        with pytest.raises(c.CodecError) as err:
            c.decode_packet(bytes(bad_type), T0)
        assert err.value.code == 'type'
    for short in (bytes(frame[:11]), b'', b'\x01'):
        with pytest.raises(c.CodecError) as err:
            c.decode_packet(short, T0)
        assert err.value.code == 'too_short'
    with pytest.raises(c.CodecError) as err:
        c.decode_packet(b'\x01' * 164, T0)
    assert err.value.code == 'too_large'


def test_body_length_mismatch_rejected():
    # 0x07 하트비트는 본문 6B 고정
    hb7 = c.encode_atak_frame(c.PACKET_HEARTBEAT, b'\x00' * 7, **META)
    with pytest.raises(c.CodecError) as err:
        c.decode_packet(hb7, T0)
    assert err.value.code == 'length'
    # 0x05 text_len 121 변조 (CRC 재계산)
    txt = bytearray(c.encode_packet({'kind': 'text', 'text': 'abc', 'pos': None}, **META))
    txt[11] = 121
    txt[10] = c.crc8(bytes(txt[:10]), bytes(txt[11:]))
    with pytest.raises(c.CodecError) as err:
        c.decode_packet(bytes(txt), T0)
    assert err.value.code == 'length'
    # 0x01 PLI 본문을 1B 줄이고 CRC 재계산
    pli = c.encode_packet({'kind': 'pli', 'lat': 37.5, 'lon': 127.25, 'alt': 0, 'heading': 0, 'speed': 0,
                           'accuracy': 0, 'symbol': 0, 'state': 0}, **META)
    short = bytearray(pli[:10] + pli[11:27])
    short[10] = c.crc8(bytes(short[:10]), bytes(short[11:]))
    with pytest.raises(c.CodecError) as err:
        c.decode_packet(bytes(short), T0)
    assert err.value.code == 'length'


def test_decode_lat_range_check():
    body = bytearray(17)
    body[0:4] = (900_000_001).to_bytes(4, 'little', signed=True)
    body[8:10] = (-32768).to_bytes(2, 'little', signed=True)
    body[10:12] = b'\xff\xff'
    body[12:14] = b'\xff\xff'
    body[14] = 255
    with pytest.raises(c.CodecError) as err:
        c.decode_packet(c.encode_atak_frame(c.PACKET_PLI, bytes(body), **META), T0)
    assert err.value.code == 'range'


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 5. 고정 코드표 (TS 와 같은 값)
# ═════════════════════════════════════════════════════════════════════════════════════════════
def test_code_tables_match_app():
    assert c.CONTACT_SYMBOLS[1:] == ('inf', 'tank', 'rec', 'eng', 'art', 'ship', 'aircraft', 'helicopter',
                                     'submarine', 'uav', 'missile')
    assert c.MARKER_SYMBOLS == ('rp', 'lz', 'op', 'cp', 'obj', 'poi', 'obs', 'mine', 'ied', 'cas')
    assert c.POSITION_STATES == (None, 'sos', 'injured', 'observing', 'ontask', 'nocomms')
    assert c.AFFILIATIONS == ('friendly', 'enemy', 'neutral', 'unidentified')
    assert c.SOS_URGENCIES == ('sos', 'medevac', 'contact', 'danger')
    assert c.LINK_MODES == ('lte', 'mesh', 'bridge')
    assert c.MEDEVAC_URGENCY_CODES == ('A', 'B', 'C', 'D', 'E')
    assert len(c.MEDEVAC_NATIONALITY_CODES) == 5

    assert c.contact_symbol_code('inf') == 1
    assert c.contact_symbol_code('missile') == 11
    assert c.contact_symbol_code('없는부호') == 0
    assert c.contact_symbol_from_code(2) == 'tank'
    assert c.contact_symbol_from_code(99) is None
    assert c.marker_symbol_code('lz') == 1 and c.marker_symbol_code('cas') == 9
    assert c.marker_symbol_from_code(4) == 'obj' and c.marker_symbol_from_code(10) is None
    assert c.position_state_code('sos') == 1 and c.position_state_code('nocomms') == 5
    assert c.position_state_code(None) == 0 and c.position_state_from_code(2) == 'injured'
    assert c.affiliation_code('friendly') == 0 and c.affiliation_code('enemy') == 1
    assert c.affiliation_code('danger') == 1 and c.affiliation_code(None) == 3
    assert c.affiliation_from_code(8) is None


def test_companion_battery_and_utf8_truncate():
    assert c.companion_battery_pct_from_millivolts(3300) == 0
    assert c.companion_battery_pct_from_millivolts(4200) == 100
    assert c.companion_battery_pct_from_millivolts(3750) == 50
    assert c.companion_battery_pct_from_millivolts(2500) == 0
    assert c.companion_battery_pct_from_millivolts(5000) == 100
    assert c.companion_battery_pct_from_millivolts(None) == 255

    assert c.utf8_truncate('abc', 10) == b'abc'
    assert c.utf8_truncate('가나다', 5) == '가'.encode()
    assert c.utf8_truncate('가나다', 6) == '가나'.encode()
    assert c.utf8_truncate('a가', 2) == b'a'


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 6. 0x3E / 0x1B 프레이밍
# ═════════════════════════════════════════════════════════════════════════════════════════════
def test_0x3e_framing_round_trip():
    payload = bytes((1, 2, 3, 4, 5))
    frame = c.encode_channel_data_command(channel_idx=1, payload=payload)
    assert len(frame) == 5 + len(payload)
    assert list(frame[:5]) == [0x3E, 1, 0xFF, 0xFF, 0xFF]
    back = c.decode_channel_data_command(frame)
    assert back['channel_idx'] == 1 and back['path_len'] == 0xFF and back['path'] == b''
    assert back['data_type'] == c.DATA_TYPE_DEV and back['payload'] == payload

    custom = c.encode_channel_data_command(channel_idx=2, data_type=0x0A01, payload=payload)
    assert list(custom[:5]) == [0x3E, 2, 0xFF, 0x01, 0x0A]
    assert c.decode_channel_data_command(custom)['data_type'] == 0x0A01


def test_0x3e_limits_and_forbidden_values():
    payload = bytes(range(163))
    frame = c.encode_channel_data_command(channel_idx=1, payload=payload)
    assert len(frame) == 168
    assert c.decode_channel_data_command(frame)['payload'] == payload

    for size in (164, 165, 166, 167):
        with pytest.raises(c.CodecError) as err:
            c.encode_channel_data_command(channel_idx=1, payload=b'\x00' * size)
        assert err.value.code == 'too_large'
    with pytest.raises(c.CodecError) as err:
        c.encode_channel_data_command(channel_idx=1, data_type=0, payload=payload)
    assert err.value.code == 'data_type'
    with pytest.raises(c.CodecError) as err:
        c.encode_channel_data_command(channel_idx=0, payload=payload)
    assert err.value.code == 'channel'
    with pytest.raises(c.CodecError) as err:
        c.encode_channel_data_command(channel_idx=1, payload=b'')
    assert err.value.code == 'empty'


def test_0x1b_receive_framing():
    payload = bytes((9, 8, 7, 6))
    frame = c.encode_channel_data_recv(channel_idx=1, payload=payload, snr_db=8)
    assert len(frame) == 9 + len(payload)
    assert frame[0] == c.RESP_CHANNEL_DATA_RECV and frame[1] == 0x20  # +8.0 dB ×4
    back = c.decode_channel_data_recv(frame)
    assert back['snr_x4'] == 32 and back['snr_db'] == 8 and back['channel_idx'] == 1
    assert back['path_len'] == 0xFF and back['hops'] == 0 and back['path_hash_mode'] is None
    assert back['data_type'] == 0xFFFF and back['payload'] == payload

    neg = c.decode_channel_data_recv(c.encode_channel_data_recv(channel_idx=2, path_len=0x42,
                                                                payload=payload, snr_x4=-12))
    assert neg['snr_x4'] == -12 and neg['snr_db'] == -3
    assert neg['path_len'] == 0x42 and neg['path_hash_mode'] == 1 and neg['hops'] == 2

    biggest = c.encode_channel_data_recv(channel_idx=1, payload=b'\x00' * 163)
    assert len(biggest) == 172 and c.decode_channel_data_recv(biggest)['data_len'] == 163

    with pytest.raises(c.CodecError) as err:
        c.encode_channel_data_recv(channel_idx=1, payload=b'\x00' * 164)
    assert err.value.code == 'too_large'
    mismatch = bytearray(frame)
    mismatch[8] = len(payload) + 1
    with pytest.raises(c.CodecError) as err:
        c.decode_channel_data_recv(bytes(mismatch))
    assert err.value.code == 'length'
    with pytest.raises(c.CodecError) as err:
        c.decode_channel_data_recv(frame[:8])
    assert err.value.code == 'too_short'
    wrong_code = bytearray(frame)
    wrong_code[0] = 0x1C
    with pytest.raises(c.CodecError) as err:
        c.decode_channel_data_recv(bytes(wrong_code))
    assert err.value.code == 'type'
    zero_type = bytearray(frame)
    zero_type[6] = zero_type[7] = 0
    with pytest.raises(c.CodecError) as err:
        c.decode_channel_data_recv(bytes(zero_type))
    assert err.value.code == 'data_type'


def test_full_pipeline_atak_frame_through_0x3e_and_0x1b():
    packet = {'kind': 'medevac', 'lat': 37.5, 'lon': 127.25, 'urgency': [1, 0, 0, 0, 0], 'equipment': 1,
              'litter': 1, 'ambulatory': 0, 'security': 0, 'marking': 3, 'nationality': 0,
              'remarks': 'NBC 없음', 'radio': '독수리'}
    atak = c.encode_packet(packet, sender_id=10, seq=42, time_ms=T0)
    cmd = c.decode_channel_data_command(c.encode_channel_data_command(channel_idx=1, payload=atak))
    assert cmd['payload'] == atak
    recv = c.decode_channel_data_recv(c.encode_channel_data_recv(channel_idx=1, path_len=0x02,
                                                                 data_type=c.DATA_TYPE_DEV, payload=cmd['payload'],
                                                                 snr_db=4))
    assert recv['hops'] == 2 and recv['snr_db'] == 4
    decoded = c.decode_packet(recv['payload'], T0)
    assert decoded.header.sender_id == 10 and decoded.header.seq == 42
    assert decoded.packet == packet


# ═════════════════════════════════════════════════════════════════════════════════════════════
# 7. 중복 제거 (LRU 512 / TTL 5분)
# ═════════════════════════════════════════════════════════════════════════════════════════════
def test_dedup_basic_semantics():
    assert c.DEDUP_CAPACITY == 512 and c.DEDUP_TTL_S == 300
    assert c.dedup_key(10, 1) == (10 << 16) | 1
    assert c.dedup_key(0xFFFF, 0xFFFF) == 0xFFFFFFFF
    flt = c.DuplicateFilter()
    now = 1_000_000.0
    assert flt.is_duplicate(10, 1, now) is False
    assert flt.is_duplicate(10, 1, now + 1) is True
    assert flt.is_duplicate(11, 1, now) is False  # 다른 sender_id 의 같은 seq 는 별개
    assert flt.is_duplicate(10, 2, now) is False
    assert flt.is_duplicate(10, 1, now + 5) is True
    assert flt.size == 3


def test_dedup_ttl_boundary():
    flt = c.DuplicateFilter()
    now = 5_000_000.0
    assert flt.is_duplicate(1, 1, now) is False
    assert flt.is_duplicate(1, 1, now + c.DEDUP_TTL_S - 1) is True
    assert flt.is_duplicate(1, 1, now + c.DEDUP_TTL_S) is False  # 정확히 5분 → 만료 → 새 패킷
    assert flt.is_duplicate(1, 1, now + c.DEDUP_TTL_S + 1) is True
    # 재전송으로 중복 처리돼도 TTL 기산점(처음 본 시각)은 늘어나지 않는다
    assert flt.is_duplicate(1, 1, now + 2 * c.DEDUP_TTL_S + 500) is False


def test_dedup_lru_eviction():
    flt = c.DuplicateFilter()
    t = 1_000_000.0
    for i in range(512):
        assert flt.is_duplicate(1, i, t) is False
    assert flt.size == 512
    assert flt.is_duplicate(1, 0, t + 1) is True   # 0번을 최근 사용으로 올림
    assert flt.is_duplicate(1, 512, t + 2) is False  # 새 항목 → 1번이 축출됨
    assert flt.size == 512
    assert flt.is_duplicate(1, 0, t + 3) is True
    assert flt.is_duplicate(1, 1, t + 4) is False  # 축출돼 새 패킷으로 받음
    assert flt.is_duplicate(1, 1, t + 5) is True
    later = t + c.DEDUP_TTL_S + 10
    assert flt.is_duplicate(2, 0, later) is False
    assert flt.size <= 512
