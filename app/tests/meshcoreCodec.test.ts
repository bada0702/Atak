import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ATAK_HEADER_BYTES, ATAK_MAX_BODY_BYTES, AFFILIATIONS, CONTACT_SYMBOLS, CodecError, DATA_TYPE_DEV, DEDUP_CAPACITY, DEDUP_TTL_MS,
  DuplicateFilter, FLAGS, LINK_MODES, MARKER_SYMBOLS, MEDEVAC_EQUIPMENT_CODES, MEDEVAC_MARKING_CODES, MEDEVAC_NATIONALITY_CODES,
  MEDEVAC_SECURITY_CODES, MEDEVAC_URGENCY_CODES, MESHCORE_MAX_CHANNEL_DATA, PACKET_TYPES, POSITION_STATES, RESP_CHANNEL_DATA_RECV,
  SOS_URGENCIES, STALE_AFTER_MS, TS_EPOCH_S, TS_PERIOD_S, affiliationCode, affiliationFromCode, companionBatteryPctFromMillivolts,
  contactSymbolCode, contactSymbolFromCode, crc8, decodeChannelDataCommand, decodeChannelDataRecv, decodePacket, dedupKey,
  encodeAtakFrame, encodeChannelDataCommand, encodeChannelDataRecv, encodePacket, markerSymbolCode, markerSymbolFromCode,
  positionStateCode, positionStateFromCode, restoreTimeMs, tsDeltaForTime, utf8TruncateBytes,
  type ChannelDataRecv, type DecodedFrame,
} from '../src/core/meshcore/codec.ts';
import {
  CMD, CompanionClient, CompanionError, DEFAULT_CHANNEL_IDX, DEFAULT_DATA_TYPE, DEFAULT_TIMEOUT_MS, KR920_MAX_MHZ, KR920_MIN_MHZ,
  PACKET_ERROR_NAMES, PUBLIC_CHANNEL_KEY_HEX, RSP, SET_CHANNEL_TIMEOUT_MS, buildAppStartCommand, buildDeviceQueryCommand,
  buildGetBatteryCommand, buildGetChannelCommand, buildGetMessageCommand, buildSetChannelCommand, buildSetDeviceTimeCommand,
  isKr920Band, isRetryablePacketError, kr920Warning, parseBatteryInfo, parseChannelInfo, parseDeviceInfo, parseSelfInfo,
  reconnectDelayMs, validateChannelSecret, type SelfInfo,
} from '../src/core/meshcore/companion.ts';
import {
  MESHCORE_RX_CHARACTERISTIC_UUID, MESHCORE_SERVICE_UUID, MESHCORE_TX_CHARACTERISTIC_UUID, MIN_MESHCORE_MTU, MockTransport,
} from '../src/core/meshcore/bleTransport.ts';

const hex = (u: Uint8Array) => Array.from(u, b => b.toString(16).padStart(2, '0')).join(' ');
const T0 = Date.UTC(2026, 0, 1, 0, 0, 10); // 2026-01-01T00:00:10Z → ts_delta 10
const META = { senderId: 10, seq: 7, flags: 0, timeMs: T0 };
const textEncoder = new TextEncoder();
const hexToBytes = (h: string) => Uint8Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));

/** node assert.throws/rejects 조건 도우미 */
const hasCode = (code: string) => (err: unknown) => err instanceof Error && (err as { code?: string }).code === code;

async function waitFor(cond: () => boolean, timeoutMs = 1000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor 시간 초과');
    await new Promise(r => setTimeout(r, 2));
  }
}

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 1. CRC-8 · ts_delta · 공통 헤더
// ═════════════════════════════════════════════════════════════════════════════════════════════
test('CRC-8/ATM(poly 0x07, init 0x00): check 값 0xF4', () => {
  assert.equal(crc8(textEncoder.encode('123456789')), 0xf4);
  // 여러 조각을 이어 계산해도 같은 값 (헤더 0..9 + 본문)
  const data = textEncoder.encode('123456789');
  assert.equal(crc8(data.subarray(0, 4), data.subarray(4)), 0xf4);
  assert.equal(crc8(new Uint8Array(0)), 0);
});

test('ts_delta: 2026-01-01 기준 초, 2^24초 주기 경계', () => {
  assert.equal(TS_EPOCH_S, Date.UTC(2026, 0, 1) / 1000);
  assert.equal(TS_PERIOD_S, 2 ** 24);
  assert.equal(tsDeltaForTime(Date.UTC(2026, 0, 1)), 0);
  assert.equal(tsDeltaForTime(Date.UTC(2026, 0, 1) + 123456 * 1000), 123456);
  // 주기(약 194.18일)를 넘어가면 다시 0부터
  assert.equal(tsDeltaForTime(Date.UTC(2026, 0, 1) + TS_PERIOD_S * 1000), 0);
  assert.equal(tsDeltaForTime(Date.UTC(2026, 0, 1) + (TS_PERIOD_S + 5) * 1000), 5);
  // 기준 이전 시각도 mod 로 감싼다
  assert.equal(tsDeltaForTime(Date.UTC(2025, 11, 31, 23, 59, 50)), TS_PERIOD_S - 10);

  // 수신 시각에 가장 가까운 절대 시각 복원 (여러 주기 뒤에도)
  const t = Date.UTC(2026, 0, 1) + 5 * TS_PERIOD_S * 1000 + 777 * 1000;
  assert.equal(restoreTimeMs(tsDeltaForTime(t), t + 30_000), t);
  assert.equal(restoreTimeMs(0, TS_EPOCH_S * 1000 + TS_PERIOD_S * 1000), TS_EPOCH_S * 1000 + TS_PERIOD_S * 1000);
});

test('공통 헤더 11B: ver/type/flags/sender_id/seq/ts_delta/crc8 왕복', () => {
  const pkt = {
    kind: 'pli', lat: 37.5, lon: 127.25, alt: 10, heading: 180, speed: 2.5, accuracy: 8, symbol: 2, state: 1,
  } as const;
  const frame = encodePacket(pkt, { senderId: 0x1234, seq: 0xabcd, flags: FLAGS.PRIORITY | FLAGS.RETX, timeMs: T0 });
  assert.equal(frame.length, 28);
  assert.equal(frame[0], 0x01);
  assert.equal(frame[1], PACKET_TYPES.PLI);
  assert.equal(frame[2], FLAGS.PRIORITY | FLAGS.RETX);
  assert.equal(frame[3], 0x34);
  assert.equal(frame[4], 0x12);
  assert.equal(frame[5], 0xcd);
  assert.equal(frame[6], 0xab);
  assert.equal(frame[7], 10);
  assert.equal(frame[8], 0);
  assert.equal(frame[9], 0);
  assert.equal(frame[10], crc8(frame.subarray(0, 10), frame.subarray(11)));
  const dec = decodePacket(frame, T0 + 60_000);
  assert.deepEqual(dec.header, {
    ver: 1, type: PACKET_TYPES.PLI, flags: FLAGS.PRIORITY | FLAGS.RETX, senderId: 0x1234, seq: 0xabcd, tsDelta: 10, crc8: frame[10],
  });
  assert.equal(dec.timeMs, T0);
  assert.equal(dec.stale, false);
  assert.deepEqual(dec.packet, pkt);
});

test('stale 판정: 수신 시각보다 10분 이상 과거면 stale', () => {
  const frame = encodePacket(
    { kind: 'heartbeat', batteryPct: 50, snrX4: 0, linkMode: 0, hops: 0, queueLen: 0, companionBatteryPct: 50 },
    { senderId: 1, seq: 1, timeMs: T0 },
  );
  assert.equal(decodePacket(frame, T0 + STALE_AFTER_MS).stale, false);
  assert.equal(decodePacket(frame, T0 + STALE_AFTER_MS + 1000).stale, true);
  assert.equal(STALE_AFTER_MS, 10 * 60_000);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 2. 7종 패킷 round-trip 및 최대 바이트
// ═════════════════════════════════════════════════════════════════════════════════════════════
test('0x01 위치(PLI): 17B 본문 / 합계 28B round-trip, 미상 센티널', () => {
  const pkt = { kind: 'pli', lat: 37.5, lon: 127.25, alt: 42, heading: 90, speed: 1.5, accuracy: 5, symbol: 1, state: 1 } as const;
  const frame = encodePacket(pkt, META);
  assert.equal(frame.length, 28);
  assert.equal(frame[1], 0x01);
  assert.deepEqual(decodePacket(frame, T0).packet, pkt);

  const unknown = { kind: 'pli', lat: -33.8688, lon: -151.2093, alt: null, heading: null, speed: null, accuracy: null, symbol: 0, state: 5 } as const;
  const frame2 = encodePacket(unknown, META);
  assert.equal(frame2.length, 28);
  const back = decodePacket(frame2, T0).packet;
  if (back.kind !== 'pli') throw new Error('pli 아님');
  assert.equal(back.alt, null);
  assert.equal(back.heading, null);
  assert.equal(back.speed, null);
  assert.equal(back.accuracy, null);
  assert.equal(back.state, 5);
  assert.ok(Math.abs(back.lat - (-33.8688)) < 1e-7);
  assert.ok(Math.abs(back.lon - (-151.2093)) < 1e-7);

  // heading 360 → 0 정규화, 최대 속도 655.34 m/s(0xFFFE) 허용, 655.35 는 0xFFFF 센티널과 충돌 → 거부
  const norm = decodePacket(encodePacket({ ...pkt, heading: 360, speed: 655.34, accuracy: 300 }, META), T0).packet;
  if (norm.kind !== 'pli') throw new Error('pli 아님');
  assert.equal(norm.heading, 0);
  assert.equal(norm.speed, 655.34);
  assert.equal(norm.accuracy, null); // 255 = ≥255 또는 미상
  assert.throws(() => encodePacket({ ...pkt, speed: 655.35 }, META), hasCode('range'));
  assert.throws(() => encodePacket({ ...pkt, lat: 91 }, META), hasCode('range'));
  assert.throws(() => encodePacket({ ...pkt, state: 6 }, META), hasCode('range'));
});

test('0x02 SOS: 최소 22B / 최대 62B, ACK_REQ 자동 세팅, UTF-8 40B 절단', () => {
  const base = { kind: 'sos', lat: 37.5, lon: 127.25, accuracy: 10, urgency: 0, text: '' } as const;
  const min = encodePacket(base, META);
  assert.equal(min.length, 22);
  assert.equal(min[1], 0x02);
  assert.equal(decodePacket(min, T0).header.flags & FLAGS.ACK_REQ, FLAGS.ACK_REQ); // 항상 ACK_REQ
  assert.deepEqual(decodePacket(min, T0).packet, base);

  const maxText = 'A'.repeat(40);
  const max = encodePacket({ ...base, text: maxText, urgency: 3 }, META);
  assert.equal(max.length, 62);
  assert.deepEqual(decodePacket(max, T0).packet, { ...base, text: maxText, urgency: 3 });

  // 한글 20자(60B) → 40B 경계: 13자(39B)에서 문자를 깨지 않고 자른다
  const ko = decodePacket(encodePacket({ ...base, text: '가'.repeat(20) }, META), T0).packet;
  if (ko.kind !== 'sos') throw new Error('sos 아님');
  assert.equal(ko.text, '가'.repeat(13));
  assert.equal(textEncoder.encode(ko.text).length, 39);
  assert.ok(encodePacket({ ...base, text: '가'.repeat(20) }, META).length <= 62);
  assert.throws(() => encodePacket({ ...base, urgency: 4 }, META), hasCode('range'));
});

test('0x03 표적/마커: 최소 30B / 최대 54B round-trip, UTF-8 24B 절단', () => {
  const base = {
    kind: 'marker', affiliation: 1, objClass: 2, symbol: 3, confidence: 80, lat: 37.5, lon: 127.25,
    alt: 12, heading: 270, speed: 0.5, label: '',
  } as const;
  const min = encodePacket(base, META);
  assert.equal(min.length, 30);
  assert.equal(min[1], 0x03);
  assert.equal(decodePacket(min, T0).header.flags & FLAGS.ACK_REQ, 0); // 마커는 ACK 대상 아님 (요청 시에만)
  assert.deepEqual(decodePacket(min, T0).packet, base);

  const maxLabel = 'B'.repeat(24);
  const max = encodePacket({ ...base, objClass: 1, symbol: 1, label: maxLabel, alt: null, heading: null, speed: null }, META);
  assert.equal(max.length, 54);
  assert.deepEqual(decodePacket(max, T0).packet, { ...base, objClass: 1, symbol: 1, label: maxLabel, alt: null, heading: null, speed: null });

  const ko = decodePacket(encodePacket({ ...base, label: '가나다라마바사아자' }, META), T0).packet;
  if (ko.kind !== 'marker') throw new Error('marker 아님');
  assert.equal(ko.label, '가나다라마바사아'); // 27B → 24B(8자)
  assert.throws(() => encodePacket({ ...base, confidence: 101 }, META), hasCode('range'));
  assert.throws(() => encodePacket({ ...base, objClass: 0 }, META), hasCode('range'));
});

test('0x04 9-Line MEDEVAC: 최소 32B / 최대 88B round-trip, ACK_REQ 자동, remarks 40B·radio 16B 절단', () => {
  const base = {
    kind: 'medevac', lat: 37.5, lon: 127.25, urgency: [1, 2, 0, 0, 0] as [number, number, number, number, number],
    equipment: 1, litter: 2, ambulatory: 1, security: 0, marking: 3, nationality: 0, remarks: '', radio: '',
  } as const;
  const min = encodePacket(base, META);
  assert.equal(min.length, 32);
  assert.equal(min[1], 0x04);
  assert.equal(decodePacket(min, T0).header.flags & FLAGS.ACK_REQ, FLAGS.ACK_REQ);
  assert.deepEqual(decodePacket(min, T0).packet, base);

  const max = encodePacket({ ...base, remarks: 'R'.repeat(40), radio: 'F'.repeat(16), urgency: [255, 0, 1, 2, 3], nationality: 5 }, META);
  assert.equal(max.length, 88);
  assert.deepEqual(decodePacket(max, T0).packet, { ...base, remarks: 'R'.repeat(40), radio: 'F'.repeat(16), urgency: [255, 0, 1, 2, 3], nationality: 5 });

  const ko = decodePacket(encodePacket({ ...base, remarks: '가'.repeat(14), radio: '가'.repeat(8) }, META), T0).packet;
  if (ko.kind !== 'medevac') throw new Error('medevac 아님');
  assert.equal(ko.remarks, '가'.repeat(13)); // 42B → 39B
  assert.equal(ko.radio, '가'.repeat(5)); // 24B → 15B
  assert.throws(() => encodePacket({ ...base, urgency: [1, 2, 3, 4] as unknown as [number, number, number, number, number] }, META), hasCode('range'));
  assert.throws(() => encodePacket({ ...base, nationality: 6 }, META), hasCode('range'));
});

test('0x05 단문 텍스트: 최소 13B / 최대 141B(위치 첨부) round-trip, 120B 절단', () => {
  const min = encodePacket({ kind: 'text', text: '', pos: null }, META);
  assert.equal(min.length, 13);
  assert.equal(min[1], 0x05);
  assert.deepEqual(decodePacket(min, T0).packet, { kind: 'text', text: '', pos: null });

  const withPos = { kind: 'text', text: '전진하라', pos: { lat: 37.5, lon: 127.25 } } as const;
  const f2 = encodePacket(withPos, META);
  assert.equal(f2.length, 11 + 1 + 12 + 1 + 8);
  assert.deepEqual(decodePacket(f2, T0).packet, withPos);

  const maxText = 'C'.repeat(120);
  const max = encodePacket({ kind: 'text', text: maxText, pos: { lat: -12.5, lon: -77.5 } }, META);
  assert.equal(max.length, 141);
  assert.deepEqual(decodePacket(max, T0).packet, { kind: 'text', text: maxText, pos: { lat: -12.5, lon: -77.5 } });
  const maxNoPos = encodePacket({ kind: 'text', text: maxText, pos: null }, META);
  assert.equal(maxNoPos.length, 133);
  assert.deepEqual(decodePacket(maxNoPos, T0).packet, { kind: 'text', text: maxText, pos: null });

  // 한글 40자 = 120B 정확히 상한. 50자(150B)는 40자로 절단
  const ko = decodePacket(encodePacket({ kind: 'text', text: '가'.repeat(50), pos: null }, META), T0).packet;
  if (ko.kind !== 'text') throw new Error('text 아님');
  assert.equal(ko.text, '가'.repeat(40));
  assert.equal(textEncoder.encode(ko.text).length, 120);
});

test('0x06 ACK: 최소 17B / 최대 49B, ACK_REQ=0 강제, reason 32B 절단', () => {
  const base = { kind: 'ack', ackStatus: 1, ackSeq: 60000, ackSender: 10, reason: '' } as const;
  const min = encodePacket(base, { ...META, flags: FLAGS.ACK_REQ | FLAGS.RETX });
  assert.equal(min.length, 17);
  assert.equal(min[1], 0x06);
  assert.equal(decodePacket(min, T0).header.flags & FLAGS.ACK_REQ, 0); // ACK 의 ACK 금지
  assert.equal(decodePacket(min, T0).header.flags & FLAGS.RETX, FLAGS.RETX);
  assert.deepEqual(decodePacket(min, T0).packet, base);

  const reason = 'D'.repeat(32);
  const max = encodePacket({ ...base, ackStatus: 2, reason }, META);
  assert.equal(max.length, 49);
  assert.deepEqual(decodePacket(max, T0).packet, { ...base, ackStatus: 2, reason });
  const ko = decodePacket(encodePacket({ ...base, reason: '사유'.repeat(20) }, META), T0).packet;
  if (ko.kind !== 'ack') throw new Error('ack 아님');
  assert.equal(ko.reason, '사유'.repeat(5)); // 120B → 30B(10자)
  assert.throws(() => encodePacket({ ...base, ackStatus: 3 }, META), hasCode('range'));
});

test('0x07 하트비트: 17B 고정 round-trip, 음수 SNR(i8) 포함', () => {
  const pkt = { kind: 'heartbeat', batteryPct: 87, snrX4: -20, linkMode: 1, hops: 2, queueLen: 3, companionBatteryPct: 78 } as const;
  const frame = encodePacket(pkt, META);
  assert.equal(frame.length, 17);
  assert.equal(frame[1], 0x07);
  assert.deepEqual(decodePacket(frame, T0).packet, pkt);

  const unknown = { kind: 'heartbeat', batteryPct: 255, snrX4: 127, linkMode: 2, hops: 255, queueLen: 255, companionBatteryPct: 255 } as const;
  assert.deepEqual(decodePacket(encodePacket(unknown, META), T0).packet, unknown);
  assert.throws(() => encodePacket({ ...pkt, batteryPct: 101 }, META), hasCode('range'));
  assert.throws(() => encodePacket({ ...pkt, snrX4: 128 }, META), hasCode('range'));
});

test('골든 벡터: 0x01 PLI / 0x06 ACK / 0x07 하트비트 바이트열 고정 (PR #12 파이썬 코덱 대조용)', () => {
  const pli = encodePacket(
    { kind: 'pli', lat: 37.5134, lon: 126.9404, alt: 42, heading: 90, speed: 1.5, accuracy: 5, symbol: 1, state: 1 },
    { senderId: 10, seq: 7, flags: 0, timeMs: T0 },
  );
  assert.equal(hex(pli), '01 01 00 0a 00 07 00 0a 00 00 b1 30 17 5c 16 60 91 a9 4b 2a 00 5a 00 96 00 05 01 01');
  const dec = decodePacket(pli, T0);
  assert.equal(dec.packet.kind, 'pli');
  assert.ok(Math.abs((dec.packet as { lat: number }).lat - 37.5134) < 1e-9);
  assert.ok(Math.abs((dec.packet as { lon: number }).lon - 126.9404) < 1e-9);

  const ack = encodePacket(
    { kind: 'ack', ackStatus: 1, ackSeq: 7, ackSender: 10, reason: 'ok' },
    { senderId: 0, seq: 8, flags: 0, timeMs: T0 },
  );
  assert.equal(hex(ack), '01 06 00 00 00 08 00 0a 00 00 5f 01 07 00 0a 00 02 6f 6b');

  const hb = encodePacket(
    { kind: 'heartbeat', batteryPct: 87, snrX4: -20, linkMode: 1, hops: 2, queueLen: 3, companionBatteryPct: 78 },
    { senderId: 10, seq: 9, timeMs: T0 },
  );
  assert.equal(hex(hb), '01 07 00 0a 00 09 00 0a 00 00 cf 57 ec 01 02 03 4e');
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 3. 163B 상한 · 손상된 CRC · 잘못된 버전/타입/길이
// ═════════════════════════════════════════════════════════════════════════════════════════════
test('상한: 본문 152B(전체 163B)까지 허용, 153B(164B)부터 거부', () => {
  assert.equal(ATAK_HEADER_BYTES, 11);
  assert.equal(ATAK_MAX_BODY_BYTES, 152);
  assert.equal(MESHCORE_MAX_CHANNEL_DATA, 163);
  const ok = encodeAtakFrame(PACKET_TYPES.TEXT, new Uint8Array(152), META);
  assert.equal(ok.length, 163);
  assert.equal(ok[10], crc8(ok.subarray(0, 10), ok.subarray(11)));
  assert.throws(() => encodeAtakFrame(PACKET_TYPES.TEXT, new Uint8Array(153), META), (err: unknown) => err instanceof CodecError && err.code === 'too_large');
  // 7종 패킷 인코더가 만드는 최대 프레임은 모두 163B 안 (가장 큰 0x05 = 141B)
  const maxText = encodePacket({ kind: 'text', text: 'X'.repeat(1000), pos: { lat: 37.5, lon: 127.25 } }, META);
  assert.equal(maxText.length, 141);
  assert.ok(maxText.length <= MESHCORE_MAX_CHANNEL_DATA);
});

test('손상된 CRC-8 거부 (본문/헤더 변조)', () => {
  const frame = encodePacket(
    { kind: 'pli', lat: 37.5, lon: 127.25, alt: 10, heading: 90, speed: 1, accuracy: 5, symbol: 1, state: 1 },
    META,
  );
  const bodyBad = frame.slice();
  bodyBad[15] ^= 0xff;
  assert.throws(() => decodePacket(bodyBad, T0), (err: unknown) => err instanceof CodecError && err.code === 'crc');
  const headerBad = frame.slice();
  headerBad[3] ^= 0x01; // sender_id
  assert.throws(() => decodePacket(headerBad, T0), (err: unknown) => err instanceof CodecError && err.code === 'crc');
  const crcBad = frame.slice();
  crcBad[10] ^= 0x01;
  assert.throws(() => decodePacket(crcBad, T0), (err: unknown) => err instanceof CodecError && err.code === 'crc');
});

test('잘못된 버전·미정의 타입·짧은 프레임 거부', () => {
  const frame = encodePacket(
    { kind: 'pli', lat: 37.5, lon: 127.25, alt: null, heading: null, speed: null, accuracy: null, symbol: 0, state: 0 },
    META,
  );
  const badVersion = frame.slice();
  badVersion[0] = 0x02;
  assert.throws(() => decodePacket(badVersion, T0), (err: unknown) => err instanceof CodecError && err.code === 'version');
  const badType = frame.slice();
  badType[1] = 0x09;
  assert.throws(() => decodePacket(badType, T0), (err: unknown) => err instanceof CodecError && err.code === 'type');
  const zeroType = frame.slice();
  zeroType[1] = 0x00;
  assert.throws(() => decodePacket(zeroType, T0), (err: unknown) => err instanceof CodecError && err.code === 'type');
  assert.throws(() => decodePacket(frame.subarray(0, 11), T0), (err: unknown) => err instanceof CodecError && err.code === 'too_short');
  assert.throws(() => decodePacket(new Uint8Array(0), T0), (err: unknown) => err instanceof CodecError && err.code === 'too_short');
});

test('본문 길이 불일치 거부 (고정 길이·가변 길이)', () => {
  // 0x07 하트비트는 본문 6B 고정 — 7B 로 만들면 CRC 는 맞아도 길이 오류
  const hb7 = encodeAtakFrame(PACKET_TYPES.HEARTBEAT, new Uint8Array(7), META);
  assert.throws(() => decodePacket(hb7, T0), (err: unknown) => err instanceof CodecError && err.code === 'length');
  // 0x05 텍스트 text_len 을 121 로 변조 (CRC 재계산) → 길이 오류
  const txt = encodePacket({ kind: 'text', text: 'abc', pos: null }, META);
  const tampered = txt.slice();
  tampered[11] = 121;
  tampered[10] = crc8(tampered.subarray(0, 10), tampered.subarray(11));
  assert.throws(() => decodePacket(tampered, T0), (err: unknown) => err instanceof CodecError && err.code === 'length');
  // 0x01 PLI 본문을 1B 줄여 CRC 재계산 → 길이 오류
  const pli = encodePacket(
    { kind: 'pli', lat: 37.5, lon: 127.25, alt: 0, heading: 0, speed: 0, accuracy: 0, symbol: 0, state: 0 },
    META,
  );
  const shortBody = new Uint8Array(pli.length - 1);
  shortBody.set(pli.subarray(0, 10), 0);
  shortBody.set(pli.subarray(11, 27), 10);
  shortBody[10] = crc8(shortBody.subarray(0, 10), shortBody.subarray(11));
  assert.throws(() => decodePacket(shortBody, T0), (err: unknown) => err instanceof CodecError && err.code === 'length');
});

test('디코드 값 범위 검사: 위도 ±90° 밖 i32 값 거부', () => {
  const body = new Uint8Array(17);
  const dv = new DataView(body.buffer);
  dv.setInt32(0, 900_000_001, true);
  dv.setInt32(4, 0, true);
  dv.setInt16(8, -32768, true);
  dv.setUint16(10, 0xffff, true);
  dv.setUint16(12, 0xffff, true);
  body[14] = 255;
  const frame = encodeAtakFrame(PACKET_TYPES.PLI, body, META);
  assert.throws(() => decodePacket(frame, T0), (err: unknown) => err instanceof CodecError && err.code === 'range');
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 4. 고정 코드표·도우미
// ═════════════════════════════════════════════════════════════════════════════════════════════
test('부록 A/B 코드표: ntds·marks·multicast 대조 고정', () => {
  assert.deepEqual(CONTACT_SYMBOLS.slice(1), ['inf', 'tank', 'rec', 'eng', 'art', 'ship', 'aircraft', 'helicopter', 'submarine', 'uav', 'missile']);
  assert.deepEqual(Array.from(MARKER_SYMBOLS), ['rp', 'lz', 'op', 'cp', 'obj', 'poi', 'obs', 'mine', 'ied', 'cas']);
  assert.deepEqual(Array.from(POSITION_STATES), [null, 'sos', 'injured', 'observing', 'ontask', 'nocomms']);
  assert.deepEqual(Array.from(AFFILIATIONS), ['friendly', 'enemy', 'neutral', 'unidentified']);
  assert.deepEqual(Array.from(SOS_URGENCIES), ['sos', 'medevac', 'contact', 'danger']);
  assert.deepEqual(Array.from(LINK_MODES), ['lte', 'mesh', 'bridge']);
  assert.deepEqual(Array.from(MEDEVAC_URGENCY_CODES), ['A', 'B', 'C', 'D', 'E']);
  assert.deepEqual(Array.from(MEDEVAC_EQUIPMENT_CODES), ['A', 'B', 'C', 'D']);
  assert.deepEqual(Array.from(MEDEVAC_SECURITY_CODES), ['N', 'P', 'E', 'X']);
  assert.deepEqual(Array.from(MEDEVAC_MARKING_CODES), ['A', 'B', 'C', 'D']);
  assert.equal(MEDEVAC_NATIONALITY_CODES.length, 5);

  assert.equal(contactSymbolCode('inf'), 1);
  assert.equal(contactSymbolCode('missile'), 11);
  assert.equal(contactSymbolCode('알수없음'), 0);
  assert.equal(contactSymbolFromCode(2), 'tank');
  assert.equal(contactSymbolFromCode(99), null);
  assert.equal(markerSymbolCode('lz'), 1);
  assert.equal(markerSymbolCode('cas'), 9);
  assert.equal(markerSymbolFromCode(4), 'obj');
  assert.equal(markerSymbolFromCode(10), null);
  assert.equal(positionStateCode('sos'), 1);
  assert.equal(positionStateCode('nocomms'), 5);
  assert.equal(positionStateCode(null), 0);
  assert.equal(positionStateFromCode(2), 'injured');
  assert.equal(positionStateFromCode(9), null);
  assert.equal(affiliationCode('friendly'), 0);
  assert.equal(affiliationCode('enemy'), 1);
  assert.equal(affiliationCode('danger'), 1); // 적 → 게이트웨이 danger 포함
  assert.equal(affiliationCode('neutral'), 2);
  assert.equal(affiliationCode(null), 3);
  assert.equal(affiliationFromCode(1), 'enemy');
  assert.equal(affiliationFromCode(8), null);
});

test('companion_battery_pct: 3.3V=0% ~ 4.2V=100% 선형, 미상 255', () => {
  assert.equal(companionBatteryPctFromMillivolts(3300), 0);
  assert.equal(companionBatteryPctFromMillivolts(4200), 100);
  assert.equal(companionBatteryPctFromMillivolts(3750), 50);
  assert.equal(companionBatteryPctFromMillivolts(2500), 0);
  assert.equal(companionBatteryPctFromMillivolts(5000), 100);
  assert.equal(companionBatteryPctFromMillivolts(null), 255);
  assert.equal(companionBatteryPctFromMillivolts(undefined), 255);
});

test('utf8TruncateBytes: 문자 경계 보존', () => {
  assert.equal(utf8TruncateBytes('abc', 10).length, 3);
  assert.equal(utf8TruncateBytes('가나다', 5).length, 3); // '가' 만
  assert.equal(utf8TruncateBytes('가나다', 6).length, 6);
  assert.equal(new TextDecoder().decode(utf8TruncateBytes('가나다', 5)), '가');
  assert.equal(utf8TruncateBytes('a가', 2).length, 1); // 'a' 만 ('가' 3B 는 넘침)
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 5. 0x3E / 0x1B 프레이밍 round-trip
// ═════════════════════════════════════════════════════════════════════════════════════════════
test('0x3E 송신 프레이밍: flood(path_len=0xFF) 레이아웃과 round-trip', () => {
  const payload = Uint8Array.from([1, 2, 3, 4, 5]);
  const frame = encodeChannelDataCommand({ channelIdx: 1, payload });
  assert.equal(frame.length, 5 + payload.length);
  assert.deepEqual(Array.from(frame.subarray(0, 5)), [0x3e, 1, 0xff, 0xff, 0xff]); // 0x3E, ch 1, flood, data_type 0xFFFF LE
  const back = decodeChannelDataCommand(frame);
  assert.equal(back.channelIdx, 1);
  assert.equal(back.pathLen, 0xff);
  assert.equal(back.path.length, 0);
  assert.equal(back.dataType, DATA_TYPE_DEV);
  assert.deepEqual(Array.from(back.payload), Array.from(payload));

  // data_type 지정 (예: 등록 예비값 0x0A01)
  const custom = encodeChannelDataCommand({ channelIdx: 2, dataType: 0x0a01, payload });
  assert.deepEqual(Array.from(custom.subarray(0, 5)), [0x3e, 2, 0xff, 0x01, 0x0a]);
  assert.equal(decodeChannelDataCommand(custom).dataType, 0x0a01);
});

test('0x3E 상한: payload 163B(프레임 168B) 허용, 164B·166B·167B 거부, data_type 0·채널 0 금지', () => {
  const payload = new Uint8Array(163).map((_, i) => i & 0xff);
  const frame = encodeChannelDataCommand({ channelIdx: 1, payload });
  assert.equal(frame.length, 168);
  assert.equal(decodeChannelDataCommand(frame).payload.length, 163);
  assert.equal(decodeChannelDataCommand(frame).payload[162], 162);

  for (const size of [164, 165, 166, 167]) {
    assert.throws(() => encodeChannelDataCommand({ channelIdx: 1, payload: new Uint8Array(size) }), (err: unknown) => err instanceof CodecError && err.code === 'too_large');
  }
  assert.throws(() => encodeChannelDataCommand({ channelIdx: 1, dataType: 0, payload }), (err: unknown) => err instanceof CodecError && err.code === 'data_type');
  assert.throws(() => encodeChannelDataCommand({ channelIdx: 0, payload }), (err: unknown) => err instanceof CodecError && err.code === 'channel');
  assert.throws(() => encodeChannelDataCommand({ channelIdx: 1, payload: new Uint8Array(0) }), (err: unknown) => err instanceof CodecError && err.code === 'empty');
});

test('0x1B 수신 프레이밍: 9B 헤더 round-trip, SNR·path_len·hops 해석', () => {
  const payload = Uint8Array.from([9, 8, 7, 6]);
  const frame = encodeChannelDataRecv({ snrDb: 8, channelIdx: 1, dataType: 0xffff, payload });
  assert.equal(frame.length, 9 + payload.length);
  assert.equal(frame[0], RESP_CHANNEL_DATA_RECV);
  assert.equal(frame[1], 0x20); // +8.0 dB ×4
  assert.equal(frame[8], payload.length);
  const back = decodeChannelDataRecv(frame);
  assert.equal(back.snrX4, 32);
  assert.equal(back.snrDb, 8);
  assert.equal(back.channelIdx, 1);
  assert.equal(back.pathLen, 0xff); // 직접 수신
  assert.equal(back.pathHashMode, null);
  assert.equal(back.hops, 0); // 직접 수신 = 0홉
  assert.equal(back.dataType, 0xffff);
  assert.equal(back.dataLen, payload.length);
  assert.deepEqual(Array.from(back.payload), Array.from(payload));

  // 음수 SNR (i8) — 0xF4 = -12 → -3.0 dB
  const neg = decodeChannelDataRecv(encodeChannelDataRecv({ snrX4: -12, channelIdx: 2, pathLen: 0x42, payload }));
  assert.equal(neg.snrX4, -12);
  assert.equal(neg.snrDb, -3);
  assert.equal(neg.pathLen, 0x42);
  assert.equal(neg.pathHashMode, 1); // 상위 2비트 + 1 = 해시 크기 2
  assert.equal(neg.hops, 2); // 하위 6비트

  // 최대: payload 163B → 프레임 172B
  const max = encodeChannelDataRecv({ channelIdx: 1, payload: new Uint8Array(163) });
  assert.equal(max.length, 172);
  assert.equal(decodeChannelDataRecv(max).dataLen, 163);
  assert.throws(() => encodeChannelDataRecv({ channelIdx: 1, payload: new Uint8Array(164) }), (err: unknown) => err instanceof CodecError && err.code === 'too_large');

  // 손상: data_len 불일치 / 짧은 프레임 / 잘못된 코드 / data_type 0
  const mismatch = frame.slice();
  mismatch[8] = payload.length + 1;
  assert.throws(() => decodeChannelDataRecv(mismatch), (err: unknown) => err instanceof CodecError && err.code === 'length');
  assert.throws(() => decodeChannelDataRecv(frame.subarray(0, 8)), (err: unknown) => err instanceof CodecError && err.code === 'too_short');
  const wrongCode = frame.slice();
  wrongCode[0] = 0x1c;
  assert.throws(() => decodeChannelDataRecv(wrongCode), (err: unknown) => err instanceof CodecError && err.code === 'type');
  const zeroType = frame.slice();
  zeroType[6] = 0;
  zeroType[7] = 0;
  assert.throws(() => decodeChannelDataRecv(zeroType), (err: unknown) => err instanceof CodecError && err.code === 'data_type');
});

test('전체 왕복: Atak 프레임 → 0x3E → 파싱 → 0x1B → 디코드', () => {
  const packet = {
    kind: 'medevac', lat: 37.5, lon: 127.25, urgency: [1, 0, 0, 0, 0] as [number, number, number, number, number],
    equipment: 1, litter: 1, ambulatory: 0, security: 0, marking: 3, nationality: 0, remarks: 'NBC 없음', radio: '독수리',
  } as const;
  const atak = encodePacket(packet, { senderId: 10, seq: 42, timeMs: T0 });
  const sent = encodeChannelDataCommand({ channelIdx: 1, payload: atak });
  const cmd = decodeChannelDataCommand(sent);
  assert.equal(hex(cmd.payload), hex(atak));
  // 모의 노드가 0x1B 로 돌려보낸다 (플러드 2홉, SNR +4.0 dB)
  const recvFrame = encodeChannelDataRecv({ snrDb: 4, channelIdx: 1, pathLen: 0x02, dataType: DATA_TYPE_DEV, payload: cmd.payload });
  const recv = decodeChannelDataRecv(recvFrame);
  assert.equal(recv.hops, 2);
  assert.equal(recv.snrDb, 4);
  const dec = decodePacket(recv.payload, T0);
  assert.equal(dec.header.senderId, 10);
  assert.equal(dec.header.seq, 42);
  assert.deepEqual(dec.packet, packet);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 6. 중복 제거 (LRU 512 / TTL 5분)
// ═════════════════════════════════════════════════════════════════════════════════════════════
test('중복 제거: 새 패킷은 false, 같은 (sender_id, seq) 는 true, 키는 32비트 (sender_id<<16)|seq', () => {
  assert.equal(DEDUP_CAPACITY, 512);
  assert.equal(DEDUP_TTL_MS, 5 * 60_000);
  assert.equal(dedupKey(10, 1), (10 << 16) | 1);
  assert.equal(dedupKey(0xffff, 0xffff), 0xffffffff);
  const d = new DuplicateFilter();
  const now = 1_000_000;
  assert.equal(d.isDuplicate(10, 1, now), false);
  assert.equal(d.isDuplicate(10, 1, now + 1000), true);
  assert.equal(d.isDuplicate(11, 1, now), false); // 다른 sender_id 의 같은 seq 는 별개
  assert.equal(d.isDuplicate(10, 2, now), false);
  assert.equal(d.isDuplicate(10, 1, now + 5000), true);
  assert.equal(d.size, 3);
});

test('중복 제거: TTL 5분 경계 — 만료된 키는 새 패킷으로 받는다', () => {
  const d = new DuplicateFilter();
  const now = 5_000_000;
  assert.equal(d.isDuplicate(1, 1, now), false);
  assert.equal(d.isDuplicate(1, 1, now + DEDUP_TTL_MS - 1), true);
  assert.equal(d.isDuplicate(1, 1, now + DEDUP_TTL_MS), false); // 정확히 5분 → 만료 → 새 패킷
  assert.equal(d.isDuplicate(1, 1, now + DEDUP_TTL_MS + 1), true);
  // 재전송으로 중복 처리돼도 TTL 기산점(처음 본 시각)은 늘어나지 않는다
  assert.equal(d.isDuplicate(1, 1, now + 2 * DEDUP_TTL_MS + 500), false);
});

test('중복 제거: LRU 512 — 513번째에 가장 오래 안 쓴 항목 축출, 다시 보면 최신으로 올라감', () => {
  const d = new DuplicateFilter();
  const t = 1_000_000;
  for (let i = 0; i < 512; i++) assert.equal(d.isDuplicate(1, i, t), false);
  assert.equal(d.size, 512);
  assert.equal(d.isDuplicate(1, 0, t + 1), true); // 0번을 최근 사용으로 올림
  assert.equal(d.isDuplicate(1, 512, t + 2), false); // 새 항목 → 1번이 축출됨
  assert.equal(d.size, 512);
  assert.equal(d.isDuplicate(1, 0, t + 3), true); // 살아 있음
  assert.equal(d.isDuplicate(1, 1, t + 4), false); // 축출돼 새 패킷으로 받음
  assert.equal(d.isDuplicate(1, 1, t + 5), true);
  assert.equal(d.size, 512);
  // 만료 항목은 축출 대상에서 먼저 정리된다 (t+TTL 넘긴 시점에 새로 넣기)
  const later = t + DEDUP_TTL_MS + 10;
  assert.equal(d.isDuplicate(2, 0, later), false);
  assert.equal(d.size <= 512, true);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 7. Companion: 상수·빌더·파서·검증
// ═════════════════════════════════════════════════════════════════════════════════════════════
test('BLE UUID·타임아웃·채널 기본값 (설계서 고정값)', () => {
  assert.equal(MESHCORE_SERVICE_UUID, '6E400001-B5A3-F393-E0A9-E50E24DCCA9E');
  assert.equal(MESHCORE_RX_CHARACTERISTIC_UUID, '6E400002-B5A3-F393-E0A9-E50E24DCCA9E');
  assert.equal(MESHCORE_TX_CHARACTERISTIC_UUID, '6E400003-B5A3-F393-E0A9-E50E24DCCA9E');
  assert.equal(MIN_MESHCORE_MTU, 171);
  assert.equal(DEFAULT_TIMEOUT_MS, 5000);
  assert.equal(SET_CHANNEL_TIMEOUT_MS, 8000);
  assert.equal(DEFAULT_CHANNEL_IDX, 1);
  assert.equal(DEFAULT_DATA_TYPE, 0xffff);
  assert.equal(KR920_MIN_MHZ, 920.0);
  assert.equal(KR920_MAX_MHZ, 923.0);
  assert.equal(CMD.APP_START, 0x01);
  assert.equal(CMD.SET_DEVICE_TIME, 0x06);
  assert.equal(CMD.DEVICE_QUERY, 0x16);
  assert.equal(CMD.SET_CHANNEL, 0x20);
  assert.equal(CMD.SEND_CHANNEL_DATA, 0x3e);
  assert.equal(RSP.PUSH_CODE_MSG_WAITING, 0x83);
  assert.equal(RSP.CHANNEL_DATA_RECV, 0x1b);
  assert.equal(PACKET_ERROR_NAMES[1], 'ERR_CODE_UNSUPPORTED_CMD');
  assert.equal(PACKET_ERROR_NAMES[2], 'ERR_CODE_NOT_FOUND');
  assert.equal(PACKET_ERROR_NAMES[3], 'ERR_CODE_TABLE_FULL');
  assert.equal(PACKET_ERROR_NAMES[6], 'ERR_CODE_ILLEGAL_ARG');
  assert.equal(isRetryablePacketError(3), true); // TABLE_FULL → 나중에 재시도
  assert.equal(isRetryablePacketError(6), false); // ILLEGAL_ARG → 영구 실패
  assert.equal(isRetryablePacketError(1), false);
  assert.equal(isRetryablePacketError(undefined), false);
});

test('명령 프레임 빌더: APP_START·DEVICE_QUERY·SET_TIME·GET_CHANNEL·GET_BATTERY·GET_MESSAGE', () => {
  const appStart = buildAppStartCommand();
  assert.equal(appStart.length, 12); // 0x01 + 예약 7 + "atak" 4
  assert.equal(appStart[0], 0x01);
  assert.deepEqual(Array.from(appStart.subarray(1, 8)), [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(new TextDecoder().decode(appStart.subarray(8)), 'atak');

  assert.deepEqual(Array.from(buildDeviceQueryCommand()), [0x16, 0x03]);
  assert.deepEqual(Array.from(buildGetBatteryCommand()), [0x14]);
  assert.deepEqual(Array.from(buildGetChannelCommand(1)), [0x1f, 1]);
  assert.deepEqual(Array.from(buildGetMessageCommand()), [0x0a]);

  const setTime = buildSetDeviceTimeCommand(1767225600);
  assert.equal(setTime.length, 5);
  assert.equal(setTime[0], 0x06);
  assert.equal(new DataView(setTime.buffer).getUint32(1, true), 1767225600);
  assert.equal(buildSetDeviceTimeCommand().length, 5);
});

test('SET_CHANNEL(0x20): 50B 레이아웃 + 제로키·공개키·#이름·채널 0 거부', () => {
  const secret = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
  const cmd = buildSetChannelCommand(1, 'ATAK-OP-7B', secret);
  assert.equal(cmd.length, 50);
  assert.equal(cmd[0], 0x20);
  assert.equal(cmd[1], 1);
  assert.equal(new TextDecoder().decode(cmd.subarray(2, 12)), 'ATAK-OP-7B');
  assert.deepEqual(Array.from(cmd.subarray(12, 34)), new Array(22).fill(0)); // null 패딩
  assert.deepEqual(Array.from(cmd.subarray(34, 50)), Array.from(secret));

  assert.throws(() => validateChannelSecret(new Uint8Array(16)), hasCode('secret_zero'));
  assert.throws(() => validateChannelSecret(hexToBytes(PUBLIC_CHANNEL_KEY_HEX)), hasCode('secret_public'));
  assert.throws(() => validateChannelSecret(new Uint8Array(15)), hasCode('secret_length'));
  assert.throws(() => buildSetChannelCommand(1, 'ATAK-OP-7B', new Uint8Array(16)), hasCode('secret_zero'));
  assert.throws(() => buildSetChannelCommand(1, 'ATAK-OP-7B', hexToBytes(PUBLIC_CHANNEL_KEY_HEX)), hasCode('secret_public'));
  assert.throws(() => buildSetChannelCommand(1, 'ATAK-OP-7B', new Uint8Array(17)), hasCode('secret_length'));
  assert.throws(() => buildSetChannelCommand(1, '#test', secret), hasCode('hashtag_channel'));
  assert.throws(() => buildSetChannelCommand(1, '  #test', secret), hasCode('hashtag_channel'));
  assert.throws(() => buildSetChannelCommand(1, '', secret), hasCode('channel_name'));
  assert.throws(() => buildSetChannelCommand(0, 'ATAK-OP-7B', secret), hasCode('channel_idx'));
  assert.throws(() => buildSetChannelCommand(256, 'ATAK-OP-7B', secret), hasCode('channel_idx'));
});

test('응답 파서: SELF_INFO · DEVICE_INFO · CHANNEL_INFO · BATTERY', () => {
  const info = parseSelfInfo(selfInfoFrame({ freqMhz: 922.1, bwKhz: 125, sf: 9, cr: 5, name: 'ATK-01' }));
  assert.equal(info.advType, 1);
  assert.equal(info.txPower, 20);
  assert.equal(info.maxTxPower, 22);
  assert.equal(info.publicKey.length, 32);
  assert.equal(info.radioFreqMhz, 922.1);
  assert.equal(info.radioBwKhz, 125);
  assert.equal(info.radioSf, 9);
  assert.equal(info.radioCr, 5);
  assert.equal(info.name, 'ATK-01');
  assert.equal(info.advLat, 37.5);
  assert.equal(info.advLon, 127);
  assert.throws(() => parseSelfInfo(new Uint8Array(57)), hasCode('protocol'));

  const dev = parseDeviceInfo(deviceInfoFrame({ fwVer: 11, maxChannels: 8, model: 'Heltec V3', ver: '1.15.0', maxContacts: 100 }));
  assert.equal(dev.fwVer, 11);
  assert.equal(dev.maxChannels, 8);
  assert.equal(dev.maxContacts, 100);
  assert.equal(dev.blePin, 123456);
  assert.equal(dev.model, 'Heltec V3');
  assert.equal(dev.ver, '1.15.0');
  assert.equal(dev.repeat, false);
  assert.equal(dev.pathHashMode, 0);

  // CHANNEL_INFO: 이름만 돌려주고 secret(16B)은 노출하지 않는다
  const ch = parseChannelInfo(channelInfoFrame(1, 'ATAK-OP-7B', Uint8Array.from({ length: 16 }, () => 0xaa)));
  assert.deepEqual(ch, { channelIdx: 1, name: 'ATAK-OP-7B' });
  assert.equal(Object.keys(ch as unknown as Record<string, unknown>).some(k => /secret/i.test(k)), false);
  assert.equal(JSON.stringify(ch).includes('170'), false);

  const bat = parseBatteryInfo(batteryFrame(4000, 100, 2048));
  assert.deepEqual(bat, { millivolts: 4000, usedKb: 100, totalKb: 2048 });
  assert.deepEqual(parseBatteryInfo(new Uint8Array([RSP.BATTERY, 0x9c, 0x0f])), { millivolts: 3996, usedKb: null, totalKb: null });
});

test('KR920 대역 검사 헬퍼: 920.0~923.0 MHz 만 허용, 기본 869.618 은 경고', () => {
  assert.equal(isKr920Band(920.0), true);
  assert.equal(isKr920Band(922.1), true);
  assert.equal(isKr920Band(923.0), true);
  assert.equal(isKr920Band(869.618), false);
  assert.equal(isKr920Band(919.99), false);
  assert.equal(isKr920Band(923.01), false);
  assert.equal(isKr920Band(Number.NaN), false);
  assert.equal(kr920Warning({ radioFreqMhz: 922.1 }), null);
  const warn = kr920Warning({ radioFreqMhz: 869.618 });
  assert.ok(warn && warn.includes('920') && warn.includes('923'));
  assert.equal(kr920Warning({ radioFreqMhz: 433.5 }) !== null, true);
  // SELF_INFO 파서와 연결: 869.618 MHz 펌웨어
  const info: SelfInfo = parseSelfInfo(selfInfoFrame({ freqMhz: 869.618 }));
  assert.equal(info.radioFreqMhz, 869.618);
  assert.equal(isKr920Band(info.radioFreqMhz), false);
});

test('재연결 지수 백오프: 1·2·4·8·16·32·60초 (+0~20% 지터)', () => {
  const base = { random: () => 0 };
  assert.equal(reconnectDelayMs(0, base), 1000);
  assert.equal(reconnectDelayMs(1, base), 2000);
  assert.equal(reconnectDelayMs(2, base), 4000);
  assert.equal(reconnectDelayMs(3, base), 8000);
  assert.equal(reconnectDelayMs(4, base), 16000);
  assert.equal(reconnectDelayMs(5, base), 32000);
  assert.equal(reconnectDelayMs(6, base), 60000);
  assert.equal(reconnectDelayMs(20, base), 60000);
  // 지터 +20%
  const maxJitter = { random: () => 1 };
  assert.equal(reconnectDelayMs(0, maxJitter), 1200);
  assert.equal(reconnectDelayMs(6, maxJitter), 72000);
  assert.equal(reconnectDelayMs(20, maxJitter), 72000);
  // 지터는 단조 증가 범위 안
  const mid = reconnectDelayMs(2, { random: () => 0.5 });
  assert.ok(mid >= 4000 && mid <= 4800);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 8. Companion 명령 큐 · 모의 노드 테스트
// ═════════════════════════════════════════════════════════════════════════════════════════════
function selfInfoFrame(opts: { freqMhz?: number; bwKhz?: number; sf?: number; cr?: number; name?: string } = {}): Uint8Array {
  const { freqMhz = 922.1, bwKhz = 125, sf = 9, cr = 5, name = 'ATK-01' } = opts;
  const nameBytes = textEncoder.encode(name);
  const out = new Uint8Array(58 + nameBytes.length);
  const dv = new DataView(out.buffer);
  out[0] = RSP.SELF_INFO;
  out[1] = 1;
  out[2] = 20;
  out[3] = 22;
  for (let i = 0; i < 32; i++) out[4 + i] = i + 1;
  dv.setInt32(36, Math.round(37.5 * 1e6), true);
  dv.setInt32(40, Math.round(127.0 * 1e6), true);
  out[44] = 0;
  out[45] = 0;
  out[46] = 0;
  out[47] = 1;
  dv.setUint32(48, Math.round(freqMhz * 1000), true);
  dv.setUint32(52, Math.round(bwKhz * 1000), true);
  out[56] = sf;
  out[57] = cr;
  out.set(nameBytes, 58);
  return out;
}

function deviceInfoFrame(opts: { fwVer?: number; maxChannels?: number; maxContacts?: number; model?: string; ver?: string } = {}): Uint8Array {
  const { fwVer = 11, maxChannels = 8, maxContacts = 100, model = 'Heltec V3', ver = '1.15.0' } = opts;
  const out = new Uint8Array(82);
  out[0] = RSP.DEVICE_INFO;
  out[1] = fwVer;
  out[2] = Math.round(maxContacts / 2);
  out[3] = maxChannels;
  new DataView(out.buffer).setUint32(4, 123456, true);
  out.set(textEncoder.encode('build-1'), 8);
  out.set(textEncoder.encode(model), 20);
  out.set(textEncoder.encode(ver), 60);
  out[80] = 0;
  out[81] = 0;
  return out;
}

function channelInfoFrame(idx: number, name: string, secret?: Uint8Array): Uint8Array {
  const out = new Uint8Array(50);
  out[0] = RSP.CHANNEL_INFO;
  out[1] = idx;
  out.set(utf8TruncateBytes(name, 32), 2);
  if (secret) out.set(secret, 34);
  else out.fill(7, 34); // 실제로는 secret 이 오지만 파서는 읽지 않는다
  return out;
}

function batteryFrame(mv = 4000, usedKb = 100, totalKb = 2048): Uint8Array {
  const out = new Uint8Array(11);
  const dv = new DataView(out.buffer);
  out[0] = RSP.BATTERY;
  dv.setUint16(1, mv, true);
  dv.setUint32(3, usedKb, true);
  dv.setUint32(7, totalKb, true);
  return out;
}

/** 모의 Companion 노드: 앱이 write 한 명령을 받아 정해진 응답을 emit 한다 */
function mockNode(t: MockTransport, opts: { freqMhz?: number; channelName?: string; maxChannels?: number; pending?: Uint8Array[] } = {}) {
  const pending = opts.pending ?? [];
  const respond = (frame: Uint8Array) => {
    switch (frame[0]) {
      case CMD.APP_START:
        t.emit(selfInfoFrame({ freqMhz: opts.freqMhz ?? 922.1 }));
        break;
      case CMD.DEVICE_QUERY:
        t.emit(deviceInfoFrame({ maxChannels: opts.maxChannels ?? 8 }));
        break;
      case CMD.GET_CHANNEL:
        t.emit(channelInfoFrame(frame[1], opts.channelName ?? 'ATAK-OP-7B'));
        break;
      case CMD.GET_BATTERY:
        t.emit(batteryFrame());
        break;
      case CMD.GET_MESSAGE:
        t.emit(pending.length > 0 ? pending.shift()! : new Uint8Array([RSP.NO_MORE_MSGS]));
        break;
      case CMD.SET_CHANNEL:
      case CMD.SEND_CHANNEL_DATA:
      case CMD.SET_DEVICE_TIME:
        t.emit(new Uint8Array([RSP.PACKET_OK]));
        break;
      default:
        break;
    }
  };
  t.onWrite = (frame) => respond(frame);
  return { pending, respond };
}

test('명령 큐: 한 번에 한 명령만 in-flight, 응답 타입으로 순차 매칭', async () => {
  // 응답을 시험이 직접 제어하도록 모의 노드 자동응답 없이 둔다
  const t = new MockTransport();
  const c = new CompanionClient({ transport: t, defaultTimeoutMs: 300 });
  await c.connect({ initialize: false });
  assert.equal(c.getState().connected, true);
  assert.equal(c.getState().ready, false);

  const p1 = c.deviceQuery();
  const p2 = c.setDeviceTime(1767225600);
  assert.equal(t.written.length, 1); // 두 번째 명령은 아직 나가지 않는다
  assert.deepEqual(Array.from(t.written[0]), [CMD.DEVICE_QUERY, 0x03]);
  assert.equal(c.getState().inFlight, 'DEVICE_QUERY');
  assert.equal(c.getState().queueLength, 1);

  // 현재 명령의 응답 타입(0x0D)이 아닌 응답과 푸시는 매칭하지 않는다
  t.emit(channelInfoFrame(1, 'X'));
  t.emit(new Uint8Array([RSP.PUSH_CODE_MSG_WAITING]));
  assert.equal(t.written.length, 1);
  assert.equal(c.getState().inFlight, 'DEVICE_QUERY');

  t.emit(deviceInfoFrame({ maxChannels: 8 }));
  const info = await p1;
  assert.equal(info.maxChannels, 8);
  assert.equal(t.written.length, 2); // 첫 응답이 오자마자 다음 명령이 나간다
  assert.equal(c.getState().inFlight, 'SET_DEVICE_TIME');
  assert.deepEqual(Array.from(t.written[1]), Array.from(buildSetDeviceTimeCommand(1767225600)));

  t.emit(new Uint8Array([RSP.PACKET_OK]));
  await p2;
  assert.equal(c.getState().inFlight, null);
  assert.equal(c.getState().queueLength, 0);
  await c.disconnect();
});

test('명령 큐: 타임아웃(모사 20ms) 후 오류를 돌려주고 다음 명령을 진행한다', async () => {
  const t = new MockTransport();
  const c = new CompanionClient({ transport: t, defaultTimeoutMs: 20 });
  await c.connect({ initialize: false });

  const p1 = c.deviceQuery(); // 응답 없음
  const p2 = c.setDeviceTime(2);
  await assert.rejects(p1, (err: unknown) => err instanceof CompanionError && err.code === 'timeout' && err.retryable === true);
  assert.equal(t.written.length, 2); // 타임아웃 시 현재 명령을 지우고 다음 명령 진행
  assert.deepEqual(Array.from(t.written[1]), Array.from(buildSetDeviceTimeCommand(2)));
  assert.equal(c.getState().inFlight, 'SET_DEVICE_TIME');

  t.emit(new Uint8Array([RSP.PACKET_OK]));
  await p2;
  assert.equal(c.getState().queueLength, 0);
  assert.equal(c.getState().inFlight, null);
  await c.disconnect();
});

test('PACKET_ERROR(0x01): 오류 코드 기록, TABLE_FULL 만 재시도 가능, ILLEGAL_ARG 는 영구 실패', async () => {
  const t = new MockTransport();
  const c = new CompanionClient({ transport: t, defaultTimeoutMs: 300 });
  await c.connect({ initialize: false });

  const p1 = c.deviceQuery();
  t.emit(new Uint8Array([RSP.PACKET_ERROR, 3]));
  await assert.rejects(p1, (err: unknown) =>
    err instanceof CompanionError && err.code === 'packet_error' && err.packetErrorCode === 3 &&
    err.packetErrorName === 'ERR_CODE_TABLE_FULL' && err.retryable === true);

  const p2 = c.setDeviceTime(1);
  t.emit(new Uint8Array([RSP.PACKET_ERROR, 6]));
  await assert.rejects(p2, (err: unknown) =>
    err instanceof CompanionError && err.code === 'packet_error' && err.packetErrorCode === 6 &&
    err.packetErrorName === 'ERR_CODE_ILLEGAL_ARG' && err.retryable === false);

  // 다음 명령은 정상 진행
  const p3 = c.setDeviceTime(3);
  t.emit(new Uint8Array([RSP.PACKET_OK]));
  await p3;
  assert.equal(t.written.length, 3);
  await c.disconnect();
});

test('connect(): 고정 초기화 순서 (APP_START→DEVICE_QUERY→GET_CHANNEL→GET_BATTERY→GET_MESSAGE 소진) 와 상태', async () => {
  const t = new MockTransport();
  mockNode(t, { freqMhz: 922.1, channelName: 'ATAK-OP-7B', maxChannels: 8 });
  const states: string[] = [];
  const c = new CompanionClient({
    transport: t, defaultTimeoutMs: 300,
    onState: s => { if (s.ready) states.push('ready'); },
  });
  await c.connect();
  const s = c.getState();
  assert.equal(s.connected, true);
  assert.equal(s.ready, true);
  assert.equal(states.at(-1), 'ready');
  assert.equal(s.selfInfo?.radioFreqMhz, 922.1);
  assert.equal(s.selfInfo?.radioBwKhz, 125);
  assert.equal(s.selfInfo?.radioSf, 9);
  assert.equal(s.selfInfo?.radioCr, 5);
  assert.equal(s.selfInfo?.name, 'ATK-01');
  assert.equal(s.radioBandOk, true);
  assert.equal(s.radioWarning, null);
  assert.equal(s.deviceInfo?.fwVer, 11);
  assert.equal(s.deviceInfo?.maxChannels, 8);
  assert.equal(s.deviceInfo?.model, 'Heltec V3');
  assert.equal(s.deviceInfo?.ver, '1.15.0');
  assert.equal(s.channelName, 'ATAK-OP-7B');
  assert.equal(s.battery?.millivolts, 4000);
  assert.equal(s.battery?.usedKb, 100);
  assert.equal(s.battery?.totalKb, 2048);
  assert.equal(s.mtu, 247);
  assert.equal(s.mtuOk, true);
  assert.equal(s.queueLength, 0);
  assert.equal(s.inFlight, null);
  assert.equal(s.reconnectAttempts, 0);

  assert.deepEqual(t.written.map(f => f[0]), [CMD.APP_START, CMD.DEVICE_QUERY, CMD.GET_CHANNEL, CMD.GET_BATTERY, CMD.GET_MESSAGE]);
  const appStart = t.written[0];
  assert.equal(appStart.length, 12);
  assert.deepEqual(Array.from(appStart.subarray(1, 8)), [0, 0, 0, 0, 0, 0, 0]);
  assert.equal(new TextDecoder().decode(appStart.subarray(8)), 'atak');
  assert.equal(t.written[2][1], 1); // GET_CHANNEL idx 1
  assert.equal(t.written[1][1], 0x03);

  // state 에는 secret 이 없다
  assert.equal(Object.keys(s).some(k => /secret/i.test(k)), false);
  await c.disconnect();
});

test('MTU < 171 이면 mtuOk=false (상태 경고용), 연결은 유지', async () => {
  const t = new MockTransport({ mtu: 23 });
  mockNode(t);
  const c = new CompanionClient({ transport: t, defaultTimeoutMs: 300 });
  await c.connect();
  assert.equal(c.getState().mtu, 23);
  assert.equal(c.getState().mtuOk, false);
  assert.equal(c.getState().ready, true);
  await c.disconnect();
});

test('KR920 밖(869.618 MHz)이면 0x3E 송신 차단 + 경고, 대역 안이면 전송', async () => {
  // 대역 밖
  const tBad = new MockTransport();
  mockNode(tBad, { freqMhz: 869.618 });
  const cBad = new CompanionClient({ transport: tBad, defaultTimeoutMs: 300 });
  await cBad.connect();
  const sb = cBad.getState();
  assert.equal(sb.ready, true);
  assert.equal(sb.radioBandOk, false);
  assert.match(String(sb.radioWarning), /920/);
  assert.equal(sb.selfInfo?.radioFreqMhz, 869.618);
  const before = tBad.written.length;
  await assert.rejects(cBad.sendChannelData(new Uint8Array([1, 2, 3])), (err: unknown) => err instanceof CompanionError && err.code === 'radio_band');
  assert.equal(tBad.written.length, before); // 0x3E 나가지 않음
  assert.equal(cBad.getState().txData, 0);
  await cBad.disconnect();
});

test('sendChannelData(0x3E): 163B payload 성공, 164B/166B 거부, 채널 0·data_type 0 거부', async () => {
  const t = new MockTransport();
  mockNode(t, { freqMhz: 922.1 });
  const c = new CompanionClient({ transport: t, defaultTimeoutMs: 300 });
  await c.connect();

  const payload = new Uint8Array(163).map((_, i) => i & 0xff);
  await c.sendChannelData(payload);
  const frame = t.written[t.written.length - 1];
  assert.equal(frame.length, 168); // 1+1+1+2+163
  assert.deepEqual(Array.from(frame.subarray(0, 5)), [0x3e, 1, 0xff, 0xff, 0xff]);
  const parsed = decodeChannelDataCommand(frame);
  assert.equal(parsed.channelIdx, 1);
  assert.equal(parsed.pathLen, 0xff);
  assert.equal(parsed.dataType, 0xffff);
  assert.deepEqual(Array.from(parsed.payload), Array.from(payload));
  assert.equal(c.getState().txData, 1);

  const n = t.written.length;
  await assert.rejects(c.sendChannelData(new Uint8Array(164)), (err: unknown) => err instanceof CodecError && err.code === 'too_large');
  await assert.rejects(c.sendChannelData(new Uint8Array(165)), (err: unknown) => err instanceof CodecError && err.code === 'too_large');
  await assert.rejects(c.sendChannelData(new Uint8Array(166)), (err: unknown) => err instanceof CodecError && err.code === 'too_large');
  await assert.rejects(c.sendChannelData(new Uint8Array([1]), { channelIdx: 0 }), (err: unknown) => err instanceof CompanionError && err.code === 'channel_idx');
  await assert.rejects(c.sendChannelData(new Uint8Array([1]), { dataType: 0 }), (err: unknown) => err instanceof CodecError && err.code === 'data_type');
  await assert.rejects(c.sendChannelData(new Uint8Array(0)), (err: unknown) => err instanceof CodecError && err.code === 'empty');
  assert.equal(t.written.length, n); // 거부된 요청은 전송되지 않음
  assert.equal(c.getState().txData, 1);

  // 실제 최대 Atak 프레임(0x05 텍스트 141B)도 그대로 전송 성공
  const big = encodePacket({ kind: 'text', text: 'a'.repeat(120), pos: { lat: 37.5, lon: 127.25 } }, META);
  assert.equal(big.length, 141);
  await c.sendChannelData(big);
  assert.equal(c.getState().txData, 2);
  assert.deepEqual(Array.from(decodeChannelDataCommand(t.written[t.written.length - 1]).payload), Array.from(big));
  await c.disconnect();
});

test('sendChannelData: 연결 없음/초기화 전(SELF_INFO 없음) 거부', async () => {
  const t = new MockTransport();
  const c = new CompanionClient({ transport: t, defaultTimeoutMs: 300, autoReconnect: false });
  await assert.rejects(c.sendChannelData(new Uint8Array([1])), (err: unknown) => err instanceof CompanionError && err.code === 'disconnected');
  await c.connect({ initialize: false });
  await assert.rejects(c.sendChannelData(new Uint8Array([1])), (err: unknown) => err instanceof CompanionError && err.code === 'not_ready');
  assert.equal(t.written.length, 0);
  await c.disconnect();
});

test('setChannel(0x20): 제로키·공개키·#이름·max_channels 초과 거부 후 아무것도 보내지 않음, 정상 주입은 50B', async () => {
  const t = new MockTransport();
  mockNode(t, { maxChannels: 8 });
  const c = new CompanionClient({ transport: t, defaultTimeoutMs: 300 });
  await c.connect();
  const n = t.written.length;
  const secret = Uint8Array.from({ length: 16 }, (_, i) => i + 1);

  await assert.rejects(c.setChannel(1, 'ATAK-OP-7B', new Uint8Array(16)), (err: unknown) => err instanceof CompanionError && err.code === 'secret_zero');
  await assert.rejects(c.setChannel(1, 'ATAK-OP-7B', hexToBytes(PUBLIC_CHANNEL_KEY_HEX)), (err: unknown) => err instanceof CompanionError && err.code === 'secret_public');
  await assert.rejects(c.setChannel(1, 'ATAK-OP-7B', new Uint8Array(15)), (err: unknown) => err instanceof CompanionError && err.code === 'secret_length');
  await assert.rejects(c.setChannel(1, '#test', secret), (err: unknown) => err instanceof CompanionError && err.code === 'hashtag_channel');
  await assert.rejects(c.setChannel(1, '', secret), (err: unknown) => err instanceof CompanionError && err.code === 'channel_name');
  await assert.rejects(c.setChannel(0, 'ATAK-OP-7B', secret), (err: unknown) => err instanceof CompanionError && err.code === 'channel_idx');
  await assert.rejects(c.setChannel(8, 'ATAK-OP-7B', secret), (err: unknown) => err instanceof CompanionError && err.code === 'channel_range');
  assert.equal(t.written.length, n); // 거부된 요청은 BLE 로 나가지 않는다

  await c.setChannel(1, 'ATAK-OP-7B', secret);
  const sent = t.written[t.written.length - 1];
  assert.equal(sent.length, 50);
  assert.equal(sent[0], 0x20);
  assert.equal(sent[1], 1);
  assert.equal(new TextDecoder().decode(sent.subarray(2, 12)), 'ATAK-OP-7B');
  assert.deepEqual(Array.from(sent.subarray(34, 50)), Array.from(secret));
  assert.equal(c.getState().channelName, 'ATAK-OP-7B');
  await c.disconnect();
});

test('수신 0x1B → Atak 프레임 디코드 → onChannelData, 손상 프레임은 rxBad, 다른 data_type 은 무시', async () => {
  // 0x1B 는 0x0A GET_MESSAGE 폴링 응답으로만 온다 (실제 Companion 과 같은 흐름)
  const t = new MockTransport();
  const pending: Uint8Array[] = [];
  mockNode(t, { pending });
  const got: Array<{ recv: ChannelDataRecv; frame: DecodedFrame | null }> = [];
  const c = new CompanionClient({
    transport: t, defaultTimeoutMs: 300,
    onChannelData: (recv, frame) => { got.push({ recv, frame }); },
  });
  await c.connect();

  const frame = encodePacket({ kind: 'text', text: '전진', pos: { lat: 37.5, lon: 127.25 } }, { senderId: 10, seq: 5, timeMs: Date.now() });
  pending.push(encodeChannelDataRecv({ snrDb: 8, channelIdx: 1, dataType: 0xffff, payload: frame }));
  await c.drainMessages();
  assert.equal(got.length, 1);
  assert.equal(got[0].recv.snrX4, 32);
  assert.equal(got[0].recv.snrDb, 8);
  assert.equal(got[0].recv.channelIdx, 1);
  assert.equal(got[0].frame?.header.senderId, 10);
  assert.equal(got[0].frame?.header.seq, 5);
  assert.deepEqual(got[0].frame?.packet, { kind: 'text', text: '전진', pos: { lat: 37.5, lon: 127.25 } });
  assert.equal(c.getState().rxData, 1);
  assert.equal(c.getState().rxBad, 0);

  // 손상된 CRC 프레임 → rxBad 증가, 콜백 호출 안 함
  const bad = frame.slice();
  bad[15] ^= 0xff;
  pending.push(encodeChannelDataRecv({ snrDb: 8, channelIdx: 1, dataType: 0xffff, payload: bad }));
  await c.drainMessages();
  assert.equal(c.getState().rxBad, 1);
  assert.equal(got.length, 1);

  // 다른 data_type 데이터그램은 우리 것이 아니다 → 무시 (rxBad 아님)
  pending.push(encodeChannelDataRecv({ snrDb: 8, channelIdx: 1, dataType: 0x0101, payload: frame }));
  await c.drainMessages();
  assert.equal(c.getState().rxBad, 1);
  assert.equal(c.getState().rxData, 1);

  // 0x1B 형식이 깨진 프레임(길이 불일치)도 rxBad
  const broken = encodeChannelDataRecv({ snrDb: 8, channelIdx: 1, dataType: 0xffff, payload: frame });
  broken[8] = frame.length + 1;
  pending.push(broken);
  await c.drainMessages();
  assert.equal(c.getState().rxBad, 2);
  await c.disconnect();
});

test('0x83 MESSAGES_WAITING → 0x0A GET_MESSAGE 폴링으로 0x1B 수신, 0x0A NO_MORE_MSGS 로 종료', async () => {
  const t = new MockTransport();
  const pending: Uint8Array[] = [];
  mockNode(t, { pending });
  const got: DecodedFrame[] = [];
  const c = new CompanionClient({
    transport: t, defaultTimeoutMs: 300,
    onChannelData: (_recv, frame) => { if (frame) got.push(frame); },
  });
  await c.connect();
  assert.equal(pending.length, 0);
  const n = t.written.length;

  const frame = encodePacket(
    { kind: 'pli', lat: 37.5, lon: 127.25, alt: null, heading: null, speed: null, accuracy: null, symbol: 1, state: 0 },
    { senderId: 10, seq: 6, timeMs: Date.now() },
  );
  pending.push(encodeChannelDataRecv({ channelIdx: 1, dataType: 0xffff, payload: frame }));
  t.emit(new Uint8Array([RSP.PUSH_CODE_MSG_WAITING]));

  await waitFor(() => got.length === 1 && c.getState().inFlight === null && c.getState().queueLength === 0);
  assert.equal(got[0].packet.kind, 'pli');
  assert.equal(got[0].header.senderId, 10);
  assert.equal(c.getState().rxData, 1);
  // GET_MESSAGE 두 번: 0x1B 하나 받고 → 다시 0x0A → NO_MORE_MSGS
  assert.deepEqual(t.written.slice(n).map(f => f[0]), [CMD.GET_MESSAGE, CMD.GET_MESSAGE]);
  await c.disconnect();
});

test('disconnect(): in-flight·대기 명령을 disconnected 로 실패시키고 자동 재연결하지 않는다', async () => {
  const t = new MockTransport();
  mockNode(t);
  const c = new CompanionClient({
    transport: t, defaultTimeoutMs: 500, autoReconnect: true,
    reconnectBaseMs: 5, reconnectMaxMs: 10, reconnectJitter: 0, random: () => 0,
  });
  await c.connect();
  t.onWrite = null; // 이후 명령에는 응답하지 않는 모의 노드
  const p1 = c.deviceQuery();
  const p2 = c.setDeviceTime(1);
  assert.equal(t.written.length, 6); // 초기화 5 + DEVICE_QUERY 1

  await c.disconnect();
  await assert.rejects(p1, (err: unknown) => err instanceof CompanionError && err.code === 'disconnected');
  await assert.rejects(p2, (err: unknown) => err instanceof CompanionError && err.code === 'disconnected');
  const attempts = t.connectAttempts;
  await new Promise(r => setTimeout(r, 30));
  assert.equal(t.connectAttempts, attempts); // 수동 해제 후 자동 재연결 없음
  assert.equal(c.getState().connected, false);
  assert.equal(c.getState().ready, false);
  assert.equal(c.getState().queueLength, 0);
  assert.equal(c.getState().inFlight, null);
});

test('BLE 끊김 → 지수 백오프 자동 재연결 후 초기화 시퀀스 재실행', async () => {
  const t = new MockTransport();
  mockNode(t);
  const c = new CompanionClient({
    transport: t, autoReconnect: true, reconnectBaseMs: 5, reconnectMaxMs: 20, reconnectJitter: 0,
    random: () => 0, defaultTimeoutMs: 300,
  });
  await c.connect();
  assert.equal(c.getState().ready, true);
  assert.equal(t.connectAttempts, 1);
  const writtenAfterInit = t.written.length;

  t.failConnects = 1; // 첫 자동 재연결만 1회 실패하도록
  t.simulateDisconnect();
  assert.equal(c.getState().connected, false);
  assert.equal(c.getState().ready, false);

  await waitFor(() => c.getState().ready === true);
  assert.equal(c.getState().connected, true);
  assert.equal(t.connectAttempts, 3); // 최초 성공 1 + 자동 재연결 실패(모사) 1 + 성공 1
  assert.equal(c.getState().reconnectAttempts, 0);
  assert.ok(t.written.length > writtenAfterInit); // 초기화 시퀀스 다시 실행
  assert.equal(c.getState().selfInfo?.radioFreqMhz, 922.1);
  assert.equal(c.getState().deviceInfo?.maxChannels, 8);
  await c.disconnect();
});

test('자동 재연결 한도(모사 2회) 실패 후 수동 재시도 필요 상태로 멈추고, reconnectNow 로 회복', async () => {
  const t = new MockTransport({ failConnects: 99 });
  const c = new CompanionClient({
    transport: t, autoReconnect: true, reconnectBaseMs: 2, reconnectMaxMs: 4, reconnectJitter: 0,
    random: () => 0, maxAutoReconnectAttempts: 2, defaultTimeoutMs: 200,
  });
  await assert.rejects(c.connect(), (err: unknown) => err instanceof CompanionError && err.code === 'connect_failed');
  await waitFor(() => c.getState().needsManualRetry === true);
  assert.equal(t.connectAttempts, 3); // 최초 1 + 자동 재연결 2 (한도)
  assert.equal(c.getState().connected, false);
  assert.equal(c.getState().reconnectAttempts, 2);

  const attemptsAtStop = t.connectAttempts;
  await new Promise(r => setTimeout(r, 30));
  assert.equal(t.connectAttempts, attemptsAtStop); // 한도 후에는 더 시도하지 않음

  // 수동 재시도 — 이번에는 연결 성공
  t.failConnects = 0;
  mockNode(t);
  await c.reconnectNow();
  assert.equal(c.getState().ready, true);
  assert.equal(c.getState().connected, true);
  assert.equal(c.getState().needsManualRetry, false);
  assert.equal(c.getState().reconnectAttempts, 0);
  await c.disconnect();
});
