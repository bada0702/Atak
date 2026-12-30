/**
 * Atak × MeshCore 바이너리 코덱 — 설계서(reports/atak-meshcore-design-20261230.md) 5장 그대로.
 *
 *   · 0x3E Channel Data Datagram 송신 프레이밍 / 0x1B Channel Data 수신 파싱 (MeshCore Companion)
 *   · Atak 공통 프레임 헤더 11바이트 + CRC-8/ATM(poly 0x07, init 0x00, xorout 0x00)
 *   · 패킷 0x01~0x07 인코드/디코드 (모두 163바이트 상한 안)
 *   · (sender_id, seq) 중복 제거 (LRU 512 / TTL 5분)
 *
 * 이 파일은 다른 앱 모듈을 실행 시점에 import 하지 않는다 (node --test 로 바로 시험하기 위함).
 * 최대 한도: application payload ≤ 163 B, 헤더 11 B, 본문 ≤ 152 B.
 */

export const MESHCORE_MAX_CHANNEL_DATA = 163;
export const ATAK_HEADER_BYTES = 11;
export const ATAK_MAX_BODY_BYTES = MESHCORE_MAX_CHANNEL_DATA - ATAK_HEADER_BYTES; // 152
export const ATAK_PROTOCOL_VERSION = 0x01;

/** 개발 기간용 data_type (배포 전 number_allocations 등록 값으로 교체) */
export const DATA_TYPE_DEV = 0xffff;
/** 0x0000 은 금지 (ERROR) */
export const DATA_TYPE_MIN = 0x0001;

export const CMD_SEND_CHANNEL_DATA = 0x3e;
export const RESP_CHANNEL_DATA_RECV = 0x1b;

export const PACKET_TYPES = {
  PLI: 0x01,
  SOS: 0x02,
  MARKER: 0x03,
  MEDEVAC: 0x04,
  TEXT: 0x05,
  ACK: 0x06,
  HEARTBEAT: 0x07,
} as const;

export type PacketTypeCode = (typeof PACKET_TYPES)[keyof typeof PACKET_TYPES];

export const FLAGS = {
  ACK_REQ: 0x01,
  PRIORITY: 0x02,
  RETX: 0x04,
  FROM_BRIDGE: 0x08,
} as const;

/** ts_delta 기준 시각: 2026-01-01T00:00:00Z (UTC epoch 초) */
export const TS_EPOCH_S = Date.UTC(2026, 0, 1) / 1000; // 1767225600
/** ts_delta 주기: 2^24 초 ≈ 194.18일 */
export const TS_PERIOD_S = 0x1000000;
/** 복원 시각이 수신 시각보다 이보다 더 과거면 stale (경보음·팝업 금지, 설계 4.4) */
export const STALE_AFTER_MS = 10 * 60_000;

export const DEDUP_CAPACITY = 512;
export const DEDUP_TTL_MS = 5 * 60_000;

export type CodecErrorCode =
  | 'too_short'
  | 'too_large'
  | 'version'
  | 'type'
  | 'length'
  | 'crc'
  | 'range'
  | 'data_type'
  | 'channel'
  | 'empty';

export class CodecError extends Error {
  readonly code: CodecErrorCode;

  constructor(code: CodecErrorCode, message: string) {
    super(message);
    this.name = 'CodecError';
    this.code = code;
  }
}

// ── 부록 A/B 고정 코드표 (ntds.ts · marks.ts · multicast.py 대조) ─────────────────────────────
// 부호 u8: 0 = 기본/미상, 1..11 = 자주 쓰는 접촉 부호 (v1 고정분). 실제 id 는 app/src/map/ntds.ts
// BUILTIN/LAND_SYMBOLS 와 multicast.py TYPE_BY_SYMBOL 에 존재하는 값만 골랐다 (설계서 초안의
// per/armor/recon/engineer/artillery 는 실제 id inf/tank/rec/eng/art 로 대조해 고정).
export const CONTACT_SYMBOLS: readonly (string | null)[] = [
  null,        // 0 기본/미상
  'inf',       // 1 보병
  'tank',      // 2 전차
  'rec',       // 3 수색·정찰
  'eng',       // 4 공병
  'art',       // 5 포병
  'ship',      // 6 수상
  'aircraft',  // 7 항공
  'helicopter',// 8 헬기
  'submarine', // 9 수중
  'uav',       // 10 무인기
  'missile',   // 11 미사일
];
export const CONTACT_SYMBOL_LABELS: readonly string[] = [
  '(미상)', '보병', '전차', '정찰', '공병', '포병', '수상', '항공', '헬기', '수중', '무인기', '미사일',
];

/** 마커 아이콘 u8: marks.ts MARKERS / multicast.py MARKER_KO 순서와 동일 */
export const MARKER_SYMBOLS: readonly string[] = [
  'rp', 'lz', 'op', 'cp', 'obj', 'poi', 'obs', 'mine', 'ied', 'cas',
];

/** 0x01 위치 state u8 ↔ 게이트웨이 Position.state 문자열 (부록 B) */
export const POSITION_STATES: readonly (string | null)[] = [
  null, 'sos', 'injured', 'observing', 'ontask', 'nocomms',
];

/** 0x03 affiliation u8 ↔ 게이트웨이 status 문자열 */
export const AFFILIATIONS: readonly string[] = ['friendly', 'enemy', 'neutral', 'unidentified'];

/** 0x02 SOS urgency u8 */
export const SOS_URGENCIES: readonly string[] = ['sos', 'medevac', 'contact', 'danger'];

/** 0x07 link_mode u8 */
export const LINK_MODES: readonly string[] = ['lte', 'mesh', 'bridge'];

/** 0x04 MEDEVAC 코드표 — features/medevac.ts 의 URGENCY/EQUIPMENT/SECURITY/MARKING/NATIONALITY_OPTIONS 순서 */
export const MEDEVAC_URGENCY_CODES = ['A', 'B', 'C', 'D', 'E'] as const;
export const MEDEVAC_EQUIPMENT_CODES = ['A', 'B', 'C', 'D'] as const;
export const MEDEVAC_SECURITY_CODES = ['N', 'P', 'E', 'X'] as const;
export const MEDEVAC_MARKING_CODES = ['A', 'B', 'C', 'D'] as const;
export const MEDEVAC_NATIONALITY_CODES = ['아군 군인', '아군 민간인', '비아군 군인', '비아군 민간인', '포로'] as const;

export function contactSymbolCode(id: string | null | undefined): number {
  if (!id) return 0;
  const i = CONTACT_SYMBOLS.indexOf(id);
  return i > 0 ? i : 0;
}

export function contactSymbolFromCode(code: number): string | null {
  return CONTACT_SYMBOLS[code] ?? null;
}

export function markerSymbolCode(icon: string | null | undefined): number {
  if (!icon) return 0;
  const i = MARKER_SYMBOLS.indexOf(icon);
  return i >= 0 ? i : 0;
}

export function markerSymbolFromCode(code: number): string | null {
  return MARKER_SYMBOLS[code] ?? null;
}

export function positionStateCode(state: string | null | undefined): number {
  if (!state) return 0;
  const i = POSITION_STATES.indexOf(state);
  return i > 0 ? i : 0;
}

export function positionStateFromCode(code: number): string | null {
  return POSITION_STATES[code] ?? null;
}

export function affiliationCode(status: string | null | undefined): number {
  if (!status) return 3;
  if (status === 'enemy' || status === 'danger') return 1; // 적(enemy→게이트웨이 danger 포함)
  const i = AFFILIATIONS.indexOf(status);
  return i >= 0 ? i : 3;
}

export function affiliationFromCode(code: number): string | null {
  return AFFILIATIONS[code] ?? null;
}

/** 0x07 companion_battery_pct: 3.3 V=0% ~ 4.2 V=100% 선형, 미상 = 255 */
export function companionBatteryPctFromMillivolts(mv: number | null | undefined): number {
  if (mv == null || !Number.isFinite(mv)) return 255;
  const pct = Math.round(((mv - 3300) / (4200 - 3300)) * 100);
  return Math.max(0, Math.min(100, pct));
}

// ── 바이트 도우미 ────────────────────────────────────────────────────────────────────────────
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

/** UTF-8 로 바꾼 뒤 maxBytes 경계에서 문자를 자르지 않고 자른다 (설계의 *_len 상한 절단 규칙) */
export function utf8TruncateBytes(text: string, maxBytes: number): Uint8Array {
  const bytes = utf8Encoder.encode(text ?? '');
  if (bytes.length <= maxBytes) return bytes;
  let end = maxBytes;
  // 첫 잘린 바이트가 앞 문자를 잇는 연속 바이트(10xxxxxx)이면 그 문자의 선두 바이트까지 되돌린다
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}

function decodeUtf8(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes);
}

function intInRange(value: number, min: number, max: number, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new CodecError('range', `${field}: 숫자가 아닙니다`);
  }
  const n = Math.round(value);
  if (n < min || n > max) throw new CodecError('range', `${field} 범위 초과: ${value} (${min}..${max})`);
  return n;
}

const encodeLat = (v: number): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < -90 || v > 90) throw new CodecError('range', `lat 범위 초과: ${v}`);
  return Math.round(v * 1e7);
};
const encodeLon = (v: number): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < -180 || v > 180) throw new CodecError('range', `lon 범위 초과: ${v}`);
  return Math.round(v * 1e7);
};
const encodeAlt = (v: number | null | undefined): number =>
  v == null ? -32768 : intInRange(v, -32767, 32767, 'alt');
const encodeHeading = (v: number | null | undefined): number => {
  if (v == null) return 0xffff;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new CodecError('range', `heading: 숫자가 아닙니다`);
  return ((Math.round(v) % 360) + 360) % 360;
};
const encodeSpeed = (v: number | null | undefined): number => {
  if (v == null) return 0xffff;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new CodecError('range', `speed 범위 초과: ${v}`);
  const n = Math.round(v * 100);
  if (n > 0xfffe) throw new CodecError('range', `speed 범위 초과: ${v} (최대 655.34 m/s)`);
  return n;
};
const encodeAccuracy = (v: number | null | undefined): number => {
  if (v == null) return 255;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new CodecError('range', `accuracy 범위 초과: ${v}`);
  return Math.min(255, Math.round(v));
};
const encodePct = (v: number, field: string): number => {
  const n = intInRange(v, 0, 255, field);
  if (n !== 255 && n > 100) throw new CodecError('range', `${field} 범위 초과: ${v} (0..100 또는 255)`);
  return n;
};

const decodeLat = (raw: number): number => {
  if (raw < -900_000_000 || raw > 900_000_000) throw new CodecError('range', `lat 값이 범위 밖: ${raw}`);
  return raw / 1e7;
};
const decodeLon = (raw: number): number => {
  if (raw < -1_800_000_000 || raw > 1_800_000_000) throw new CodecError('range', `lon 값이 범위 밖: ${raw}`);
  return raw / 1e7;
};

// ── CRC-8/ATM: poly 0x07, init 0x00, xorout 0x00, 비반사 ─────────────────────────────────────
export function crc8(...chunks: Uint8Array[]): number {
  let crc = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      crc ^= chunk[i];
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x80) ? (((crc << 1) ^ 0x07) & 0xff) : ((crc << 1) & 0xff);
      }
    }
  }
  return crc & 0xff;
}

// ── ts_delta (24비트, 2026-01-01T00:00:00Z 기준 경과 초 mod 2^24) ─────────────────────────────
export function tsDeltaForTime(timeMs: number): number {
  const sec = Math.floor(timeMs / 1000);
  const delta = (sec - TS_EPOCH_S) % TS_PERIOD_S;
  return ((delta % TS_PERIOD_S) + TS_PERIOD_S) % TS_PERIOD_S;
}

/** 수신 시각에 가장 가까운 값으로 절대 시각(ms)을 복원한다 */
export function restoreTimeMs(tsDelta: number, nowMs: number): number {
  const nowS = Math.floor(nowMs / 1000);
  const rawS = TS_EPOCH_S + (((tsDelta % TS_PERIOD_S) + TS_PERIOD_S) % TS_PERIOD_S);
  const k = Math.round((nowS - rawS) / TS_PERIOD_S);
  return (rawS + k * TS_PERIOD_S) * 1000;
}

// ── 패킷 타입 ────────────────────────────────────────────────────────────────────────────────
export interface PositionPacket {
  kind: 'pli';
  lat: number;
  lon: number;
  alt: number | null;
  heading: number | null;
  speed: number | null;
  /** m, null = 255(≥255 또는 미상) */
  accuracy: number | null;
  /** CONTACT_SYMBOLS 코드 (0=기본/미상) */
  symbol: number;
  /** POSITION_STATES 코드 (0 정상 … 5 통신 두절) */
  state: number;
}

export interface SosPacket {
  kind: 'sos';
  lat: number;
  lon: number;
  accuracy: number | null;
  /** 0=SOS, 1=MEDEVAC 요청, 2=교전 접촉, 3=위험 경보 */
  urgency: number;
  /** UTF-8 ≤ 40 B 로 절단 */
  text: string;
}

export interface MarkerPacket {
  kind: 'marker';
  /** 0 friendly, 1 enemy(danger 포함), 2 neutral, 3 unidentified */
  affiliation: number;
  /** 1 마커(marker), 2 접촉 보고(contact) */
  objClass: number;
  symbol: number;
  /** 0..100 % */
  confidence: number;
  lat: number;
  lon: number;
  alt: number | null;
  heading: number | null;
  speed: number | null;
  /** UTF-8 ≤ 24 B 로 절단 */
  label: string;
}

export interface MedevacPacket {
  kind: 'medevac';
  lat: number;
  lon: number;
  /** L3: A..E 환자 수 (u8 ×5, 0..255) */
  urgency: [number, number, number, number, number];
  /** L4: 0=A 없음, 1=B 호이스트, 2=C 구출장비, 3=D 인공호흡기 */
  equipment: number;
  /** L5 들것 수 0..255 */
  litter: number;
  /** L5 도보 수 0..255 */
  ambulatory: number;
  /** L6: 0=N, 1=P, 2=E, 3=X */
  security: number;
  /** L7: 0=A, 1=B, 2=C, 3=D */
  marking: number;
  /** L8: 0..4 = NATIONALITY_OPTIONS 순번, 5=기타 */
  nationality: number;
  /** L9 UTF-8 ≤ 40 B */
  remarks: string;
  /** L2 호출부호/주파수 UTF-8 ≤ 16 B */
  radio: string;
}

export interface TextPacket {
  kind: 'text';
  /** UTF-8 ≤ 120 B */
  text: string;
  /** 교신에 첨부한 위치 (has_pos=1) */
  pos: { lat: number; lon: number } | null;
}

export interface AckPacket {
  kind: 'ack';
  /** 0=브리지 수신, 1=팀 전달 완료, 2=거부 */
  ackStatus: number;
  ackSeq: number;
  ackSender: number;
  /** UTF-8 ≤ 32 B */
  reason: string;
}

export interface HeartbeatPacket {
  kind: 'heartbeat';
  /** 단말 배터리 % (0..100, 255=미상) */
  batteryPct: number;
  /** 마지막 수신 SNR(dB×4), 0x7F=미측정 */
  snrX4: number;
  /** 0=LTE, 1=MESH, 2=BRIDGE */
  linkMode: number;
  /** 마지막 수신 path_len & 0x3F (0=직접), 0xFF=미측정 */
  hops: number;
  /** 보낼 함 대기 수 (포화 255) */
  queueLen: number;
  /** MeshCore 노드 배터리 % (0..100, 255=미상) */
  companionBatteryPct: number;
}

export type AtakPacket =
  | PositionPacket
  | SosPacket
  | MarkerPacket
  | MedevacPacket
  | TextPacket
  | AckPacket
  | HeartbeatPacket;

export interface FrameHeader {
  ver: number;
  type: number;
  flags: number;
  senderId: number;
  seq: number;
  tsDelta: number;
  crc8: number;
}

export interface EncodeMeta {
  /** 게이트웨이 발급 노드 ID. 0 = 지휘소 브리지, 0xFFFF = 미배정 */
  senderId: number;
  seq: number;
  flags?: number;
  /** 절대 시각(ms epoch). 생략하면 tsDelta 를 직접 준다 */
  timeMs?: number;
  tsDelta?: number;
}

export interface DecodedFrame {
  header: FrameHeader;
  /** ts_delta 를 수신 시각 기준 가장 가까운 절대 시각(ms)으로 복원한 값 */
  timeMs: number;
  /** 수신 시각보다 10분 이상 과거 — 표시만 하고 경보음·팝업 금지 */
  stale: boolean;
  packet: AtakPacket;
}

const TYPE_BY_KIND: Record<AtakPacket['kind'], PacketTypeCode> = {
  pli: PACKET_TYPES.PLI,
  sos: PACKET_TYPES.SOS,
  marker: PACKET_TYPES.MARKER,
  medevac: PACKET_TYPES.MEDEVAC,
  text: PACKET_TYPES.TEXT,
  ack: PACKET_TYPES.ACK,
  heartbeat: PACKET_TYPES.HEARTBEAT,
};

export function isPacketType(code: number): code is PacketTypeCode {
  return code >= PACKET_TYPES.PLI && code <= PACKET_TYPES.HEARTBEAT;
}

// ── 본문 인코더/디코더 ────────────────────────────────────────────────────────────────────────
function encodeBody(packet: AtakPacket): Uint8Array {
  switch (packet.kind) {
    case 'pli': {
      const body = new Uint8Array(17);
      const dv = new DataView(body.buffer);
      dv.setInt32(0, encodeLat(packet.lat), true);
      dv.setInt32(4, encodeLon(packet.lon), true);
      dv.setInt16(8, encodeAlt(packet.alt), true);
      dv.setUint16(10, encodeHeading(packet.heading), true);
      dv.setUint16(12, encodeSpeed(packet.speed), true);
      body[14] = encodeAccuracy(packet.accuracy);
      body[15] = intInRange(packet.symbol, 0, 255, 'symbol');
      body[16] = intInRange(packet.state, 0, 5, 'state');
      return body;
    }
    case 'sos': {
      const text = utf8TruncateBytes(packet.text ?? '', 40);
      const body = new Uint8Array(11 + text.length);
      const dv = new DataView(body.buffer);
      dv.setInt32(0, encodeLat(packet.lat), true);
      dv.setInt32(4, encodeLon(packet.lon), true);
      body[8] = encodeAccuracy(packet.accuracy);
      body[9] = intInRange(packet.urgency, 0, 3, 'urgency');
      body[10] = text.length;
      body.set(text, 11);
      return body;
    }
    case 'marker': {
      const label = utf8TruncateBytes(packet.label ?? '', 24);
      const body = new Uint8Array(19 + label.length);
      const dv = new DataView(body.buffer);
      body[0] = intInRange(packet.affiliation, 0, 3, 'affiliation');
      body[1] = intInRange(packet.objClass, 1, 2, 'objClass');
      body[2] = intInRange(packet.symbol, 0, 255, 'symbol');
      body[3] = intInRange(packet.confidence, 0, 100, 'confidence');
      dv.setInt32(4, encodeLat(packet.lat), true);
      dv.setInt32(8, encodeLon(packet.lon), true);
      dv.setInt16(12, encodeAlt(packet.alt), true);
      dv.setUint16(14, encodeHeading(packet.heading), true);
      dv.setUint16(16, encodeSpeed(packet.speed), true);
      body[18] = label.length;
      body.set(label, 19);
      return body;
    }
    case 'medevac': {
      const remarks = utf8TruncateBytes(packet.remarks ?? '', 40);
      const radio = utf8TruncateBytes(packet.radio ?? '', 16);
      if (packet.urgency.length !== 5) throw new CodecError('range', 'urgency 는 5개(A..E)여야 합니다');
      const body = new Uint8Array(20 + remarks.length + 1 + radio.length);
      const dv = new DataView(body.buffer);
      dv.setInt32(0, encodeLat(packet.lat), true);
      dv.setInt32(4, encodeLon(packet.lon), true);
      for (let i = 0; i < 5; i++) body[8 + i] = intInRange(packet.urgency[i], 0, 255, `urgency[${i}]`);
      body[13] = intInRange(packet.equipment, 0, 3, 'equipment');
      body[14] = intInRange(packet.litter, 0, 255, 'litter');
      body[15] = intInRange(packet.ambulatory, 0, 255, 'ambulatory');
      body[16] = intInRange(packet.security, 0, 3, 'security');
      body[17] = intInRange(packet.marking, 0, 3, 'marking');
      body[18] = intInRange(packet.nationality, 0, 5, 'nationality');
      body[19] = remarks.length;
      body.set(remarks, 20);
      const radioLenAt = 20 + remarks.length;
      body[radioLenAt] = radio.length;
      body.set(radio, radioLenAt + 1);
      return body;
    }
    case 'text': {
      const text = utf8TruncateBytes(packet.text ?? '', 120);
      const withPos = packet.pos != null;
      const body = new Uint8Array(1 + text.length + 1 + (withPos ? 8 : 0));
      body[0] = text.length;
      body.set(text, 1);
      const flagAt = 1 + text.length;
      body[flagAt] = withPos ? 1 : 0;
      if (withPos) {
        const dv = new DataView(body.buffer);
        dv.setInt32(flagAt + 1, encodeLat(packet.pos!.lat), true);
        dv.setInt32(flagAt + 5, encodeLon(packet.pos!.lon), true);
      }
      return body;
    }
    case 'ack': {
      const reason = utf8TruncateBytes(packet.reason ?? '', 32);
      const body = new Uint8Array(6 + reason.length);
      const dv = new DataView(body.buffer);
      body[0] = intInRange(packet.ackStatus, 0, 2, 'ackStatus');
      dv.setUint16(1, intInRange(packet.ackSeq, 0, 65535, 'ackSeq'), true);
      dv.setUint16(3, intInRange(packet.ackSender, 0, 65535, 'ackSender'), true);
      body[5] = reason.length;
      body.set(reason, 6);
      return body;
    }
    case 'heartbeat': {
      const body = new Uint8Array(6);
      const dv = new DataView(body.buffer);
      body[0] = encodePct(packet.batteryPct, 'batteryPct');
      dv.setInt8(1, intInRange(packet.snrX4, -128, 127, 'snrX4'));
      body[2] = intInRange(packet.linkMode, 0, 2, 'linkMode');
      body[3] = intInRange(packet.hops, 0, 255, 'hops');
      body[4] = intInRange(packet.queueLen, 0, 255, 'queueLen');
      body[5] = encodePct(packet.companionBatteryPct, 'companionBatteryPct');
      return body;
    }
  }
}

function decodeBody(type: PacketTypeCode, body: Uint8Array): AtakPacket {
  const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
  switch (type) {
    case PACKET_TYPES.PLI: {
      if (body.length !== 17) throw new CodecError('length', `0x01 위치 본문은 17B 여야 합니다 (실제 ${body.length}B)`);
      const alt = dv.getInt16(8, true);
      const heading = dv.getUint16(10, true);
      const speed = dv.getUint16(12, true);
      return {
        kind: 'pli',
        lat: decodeLat(dv.getInt32(0, true)),
        lon: decodeLon(dv.getInt32(4, true)),
        alt: alt === -32768 ? null : alt,
        heading: heading === 0xffff ? null : heading,
        speed: speed === 0xffff ? null : speed / 100,
        accuracy: body[14] === 255 ? null : body[14],
        symbol: body[15],
        state: body[16],
      };
    }
    case PACKET_TYPES.SOS: {
      if (body.length < 11) throw new CodecError('length', `0x02 SOS 본문이 11B 보다 짧습니다 (${body.length}B)`);
      const textLen = body[10];
      if (textLen > 40 || body.length !== 11 + textLen) {
        throw new CodecError('length', `0x02 SOS text_len(${textLen})과 본문 길이(${body.length}B)가 맞지 않습니다`);
      }
      return {
        kind: 'sos',
        lat: decodeLat(dv.getInt32(0, true)),
        lon: decodeLon(dv.getInt32(4, true)),
        accuracy: body[8] === 255 ? null : body[8],
        urgency: body[9],
        text: decodeUtf8(body.subarray(11, 11 + textLen)),
      };
    }
    case PACKET_TYPES.MARKER: {
      if (body.length < 19) throw new CodecError('length', `0x03 마커 본문이 19B 보다 짧습니다 (${body.length}B)`);
      const labelLen = body[18];
      if (labelLen > 24 || body.length !== 19 + labelLen) {
        throw new CodecError('length', `0x03 마커 label_len(${labelLen})과 본문 길이(${body.length}B)가 맞지 않습니다`);
      }
      const alt = dv.getInt16(12, true);
      const heading = dv.getUint16(14, true);
      const speed = dv.getUint16(16, true);
      return {
        kind: 'marker',
        affiliation: body[0],
        objClass: body[1],
        symbol: body[2],
        confidence: body[3],
        lat: decodeLat(dv.getInt32(4, true)),
        lon: decodeLon(dv.getInt32(8, true)),
        alt: alt === -32768 ? null : alt,
        heading: heading === 0xffff ? null : heading,
        speed: speed === 0xffff ? null : speed / 100,
        label: decodeUtf8(body.subarray(19, 19 + labelLen)),
      };
    }
    case PACKET_TYPES.MEDEVAC: {
      if (body.length < 21) throw new CodecError('length', `0x04 MEDEVAC 본문이 21B 보다 짧습니다 (${body.length}B)`);
      const remarksLen = body[19];
      if (remarksLen > 40) throw new CodecError('length', `0x04 MEDEVAC remarks_len 범위 초과: ${remarksLen}`);
      const radioLenAt = 20 + remarksLen;
      if (body.length < radioLenAt + 1) throw new CodecError('length', '0x04 MEDEVAC radio_len 위치가 본문을 넘습니다');
      const radioLen = body[radioLenAt];
      if (radioLen > 16) throw new CodecError('length', `0x04 MEDEVAC radio_len 범위 초과: ${radioLen}`);
      if (body.length !== radioLenAt + 1 + radioLen) {
        throw new CodecError('length', `0x04 MEDEVAC 본문 길이(${body.length}B)가 remarks(${remarksLen})·radio(${radioLen})와 맞지 않습니다`);
      }
      return {
        kind: 'medevac',
        lat: decodeLat(dv.getInt32(0, true)),
        lon: decodeLon(dv.getInt32(4, true)),
        urgency: [body[8], body[9], body[10], body[11], body[12]],
        equipment: body[13],
        litter: body[14],
        ambulatory: body[15],
        security: body[16],
        marking: body[17],
        nationality: body[18],
        remarks: decodeUtf8(body.subarray(20, 20 + remarksLen)),
        radio: decodeUtf8(body.subarray(radioLenAt + 1, radioLenAt + 1 + radioLen)),
      };
    }
    case PACKET_TYPES.TEXT: {
      if (body.length < 2) throw new CodecError('length', `0x05 텍스트 본문이 2B 보다 짧습니다 (${body.length}B)`);
      const textLen = body[0];
      if (textLen > 120) throw new CodecError('length', `0x05 텍스트 text_len 범위 초과: ${textLen}`);
      const flagAt = 1 + textLen;
      if (body.length < flagAt + 1) throw new CodecError('length', '0x05 텍스트 has_pos 위치가 본문을 넘습니다');
      const hasPos = body[flagAt];
      if (hasPos !== 0 && hasPos !== 1) throw new CodecError('range', `0x05 텍스트 has_pos 값이 잘못됨: ${hasPos}`);
      const expected = flagAt + 1 + (hasPos === 1 ? 8 : 0);
      if (body.length !== expected) {
        throw new CodecError('length', `0x05 텍스트 본문 길이(${body.length}B)가 text_len(${textLen})·has_pos(${hasPos})와 맞지 않습니다`);
      }
      let pos: { lat: number; lon: number } | null = null;
      if (hasPos === 1) {
        pos = { lat: decodeLat(dv.getInt32(flagAt + 1, true)), lon: decodeLon(dv.getInt32(flagAt + 5, true)) };
      }
      return { kind: 'text', text: decodeUtf8(body.subarray(1, 1 + textLen)), pos };
    }
    case PACKET_TYPES.ACK: {
      if (body.length < 6) throw new CodecError('length', `0x06 ACK 본문이 6B 보다 짧습니다 (${body.length}B)`);
      const reasonLen = body[5];
      if (reasonLen > 32 || body.length !== 6 + reasonLen) {
        throw new CodecError('length', `0x06 ACK reason_len(${reasonLen})과 본문 길이(${body.length}B)가 맞지 않습니다`);
      }
      return {
        kind: 'ack',
        ackStatus: body[0],
        ackSeq: dv.getUint16(1, true),
        ackSender: dv.getUint16(3, true),
        reason: decodeUtf8(body.subarray(6, 6 + reasonLen)),
      };
    }
    case PACKET_TYPES.HEARTBEAT: {
      if (body.length !== 6) throw new CodecError('length', `0x07 하트비트 본문은 6B 여야 합니다 (실제 ${body.length}B)`);
      return {
        kind: 'heartbeat',
        batteryPct: body[0],
        snrX4: dv.getInt8(1),
        linkMode: body[2],
        hops: body[3],
        queueLen: body[4],
        companionBatteryPct: body[5],
      };
    }
  }
}

// ── 프레임(헤더 11B + 본문) ──────────────────────────────────────────────────────────────────
/** 저수준: 타입 코드와 본문 바이트로 Atak 프레임을 만든다 (163B 상한 검증 포함) */
export function encodeAtakFrame(type: PacketTypeCode, body: Uint8Array, meta: EncodeMeta): Uint8Array {
  if (!isPacketType(type)) throw new CodecError('type', `정의되지 않은 패킷 타입: ${type}`);
  if (body.length > ATAK_MAX_BODY_BYTES) {
    throw new CodecError('too_large', `본문이 ${body.length}B — 상한 초과 (본문 ≤ ${ATAK_MAX_BODY_BYTES}B, 전체 ≤ ${MESHCORE_MAX_CHANNEL_DATA}B)`);
  }
  const total = ATAK_HEADER_BYTES + body.length;
  if (total > MESHCORE_MAX_CHANNEL_DATA) {
    throw new CodecError('too_large', `프레임이 ${total}B — 상한 ${MESHCORE_MAX_CHANNEL_DATA}B 초과`);
  }
  const senderId = intInRange(meta.senderId, 0, 0xffff, 'senderId');
  const seq = intInRange(meta.seq, 0, 0xffff, 'seq');
  let flags = (meta.flags ?? 0) & 0xff;
  // 설계 4.5/5.3: SOS·MEDEVAC 은 항상 ACK_REQ=1, ACK 자체는 ACK_REQ=0 (ACK의 ACK 금지)
  if (type === PACKET_TYPES.SOS || type === PACKET_TYPES.MEDEVAC) flags |= FLAGS.ACK_REQ;
  if (type === PACKET_TYPES.ACK) flags &= ~FLAGS.ACK_REQ;
  const tsDelta = meta.tsDelta !== undefined ? meta.tsDelta : tsDeltaForTime(meta.timeMs ?? Date.now());
  const ts = intInRange(tsDelta, 0, TS_PERIOD_S - 1, 'tsDelta');

  const out = new Uint8Array(total);
  out[0] = ATAK_PROTOCOL_VERSION;
  out[1] = type;
  out[2] = flags;
  out[3] = senderId & 0xff;
  out[4] = (senderId >>> 8) & 0xff;
  out[5] = seq & 0xff;
  out[6] = (seq >>> 8) & 0xff;
  out[7] = ts & 0xff;
  out[8] = (ts >>> 8) & 0xff;
  out[9] = (ts >>> 16) & 0xff;
  out.set(body, ATAK_HEADER_BYTES);
  // crc8 = CRC-8/ATM(바이트 0..9 + 본문 전체)
  out[10] = crc8(out.subarray(0, 10), body);
  return out;
}

/** 패킷 객체 → Atak 프레임 바이트 (헤더 포함, ≤ 163B) */
export function encodePacket(packet: AtakPacket, meta: EncodeMeta): Uint8Array {
  const type = TYPE_BY_KIND[packet.kind];
  if (type === undefined) throw new CodecError('type', `알 수 없는 패킷 kind: ${(packet as { kind?: string }).kind}`);
  return encodeAtakFrame(type, encodeBody(packet), meta);
}

/** Atak 프레임 바이트 → 헤더 + 패킷 (ver/type/길이/CRC 검증 실패는 CodecError) */
export function decodePacket(bytes: Uint8Array, nowMs: number = Date.now()): DecodedFrame {
  if (bytes.length < ATAK_HEADER_BYTES + 1) {
    throw new CodecError('too_short', `Atak 프레임이 너무 짧습니다 (${bytes.length}B < ${ATAK_HEADER_BYTES + 1}B)`);
  }
  if (bytes.length > MESHCORE_MAX_CHANNEL_DATA) {
    throw new CodecError('too_large', `Atak 프레임이 ${bytes.length}B — 상한 ${MESHCORE_MAX_CHANNEL_DATA}B 초과`);
  }
  if (bytes[0] !== ATAK_PROTOCOL_VERSION) {
    throw new CodecError('version', `지원하지 않는 프로토콜 버전: 0x${bytes[0].toString(16)}`);
  }
  const type = bytes[1];
  if (!isPacketType(type)) throw new CodecError('type', `정의되지 않은 패킷 타입: 0x${type.toString(16)}`);
  const body = bytes.subarray(ATAK_HEADER_BYTES);
  const expected = crc8(bytes.subarray(0, 10), body);
  if (expected !== bytes[10]) {
    throw new CodecError('crc', `CRC-8 불일치: 계산 0x${expected.toString(16)}, 프레임 0x${bytes[10].toString(16)}`);
  }
  const packet = decodeBody(type, body);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const header: FrameHeader = {
    ver: bytes[0],
    type,
    flags: bytes[2],
    senderId: dv.getUint16(3, true),
    seq: dv.getUint16(5, true),
    tsDelta: bytes[7] | (bytes[8] << 8) | (bytes[9] << 16),
    crc8: bytes[10],
  };
  const timeMs = restoreTimeMs(header.tsDelta, nowMs);
  return { header, timeMs, stale: nowMs - timeMs > STALE_AFTER_MS, packet };
}

// ── MeshCore 0x3E / 0x1B 프레이밍 ────────────────────────────────────────────────────────────
export interface ChannelDataCommand {
  channelIdx: number;
  pathLen: number;
  path: Uint8Array;
  dataType: number;
  payload: Uint8Array;
}

/**
 * 0x3E CMD_SEND_CHANNEL_DATA (앱 → Companion, BLE RX에 1 write)
 *   0x3E | channel_idx | path_len(0xFF = flood) | data_type(u16LE) | payload(≤163B)
 * v1은 항상 플러드(경로 바이트 없음). 채널 0(공개 채널)으로는 보내지 않는다.
 */
export function encodeChannelDataCommand(opts: { channelIdx: number; payload: Uint8Array; dataType?: number }): Uint8Array {
  const channelIdx = intInRange(opts.channelIdx, 0, 255, 'channelIdx');
  if (channelIdx === 0) throw new CodecError('channel', '채널 0은 공개 채널입니다 — 0x3E를 0번으로 보내지 않습니다');
  const dataType = opts.dataType ?? DATA_TYPE_DEV;
  if (!Number.isInteger(dataType) || dataType < DATA_TYPE_MIN || dataType > 0xffff) {
    throw new CodecError('data_type', `data_type 이 범위 밖입니다: 0x${Number(dataType).toString(16)} (0x0001..0xFFFF, 0x0000 금지)`);
  }
  const payload = opts.payload;
  if (!(payload instanceof Uint8Array)) throw new CodecError('range', 'payload 는 Uint8Array 여야 합니다');
  if (payload.length === 0) throw new CodecError('empty', 'payload 가 비어 있습니다');
  if (payload.length > MESHCORE_MAX_CHANNEL_DATA) {
    throw new CodecError('too_large', `채널 데이터 payload 가 ${payload.length}B — 상한 ${MESHCORE_MAX_CHANNEL_DATA}B 초과 (166B 이상은 라디오에서 영구 실패하므로 재시도 금지)`);
  }
  const out = new Uint8Array(5 + payload.length);
  out[0] = CMD_SEND_CHANNEL_DATA;
  out[1] = channelIdx;
  out[2] = 0xff; // flood
  out[3] = dataType & 0xff;
  out[4] = (dataType >>> 8) & 0xff;
  out.set(payload, 5);
  return out;
}

/** 0x3E 송신 프레임 파서 (왕복 검증·모의 노드용) */
export function decodeChannelDataCommand(bytes: Uint8Array): ChannelDataCommand {
  if (bytes.length < 5) throw new CodecError('too_short', `0x3E 프레임이 너무 짧습니다 (${bytes.length}B)`);
  if (bytes[0] !== CMD_SEND_CHANNEL_DATA) throw new CodecError('type', `0x3E 프레임이 아닙니다: 0x${bytes[0].toString(16)}`);
  const channelIdx = bytes[1];
  const pathLen = bytes[2];
  let cursor: number;
  let path: Uint8Array;
  if (pathLen === 0xff) {
    path = new Uint8Array(0);
    cursor = 3;
  } else {
    const hops = pathLen & 0x3f;
    const hashSize = (pathLen >> 6) + 1;
    const pathBytes = hops * hashSize;
    if (bytes.length < 3 + pathBytes + 2) throw new CodecError('length', '0x3E path 길이가 프레임을 넘습니다');
    path = bytes.subarray(3, 3 + pathBytes);
    cursor = 3 + pathBytes;
  }
  const dataType = bytes[cursor] | (bytes[cursor + 1] << 8);
  if (dataType === 0) throw new CodecError('data_type', 'data_type 0x0000 은 금지입니다');
  const payload = bytes.subarray(cursor + 2);
  if (payload.length === 0) throw new CodecError('length', '0x3E payload 가 비어 있습니다');
  if (payload.length > MESHCORE_MAX_CHANNEL_DATA) throw new CodecError('too_large', `0x3E payload ${payload.length}B > ${MESHCORE_MAX_CHANNEL_DATA}B`);
  return { channelIdx, pathLen, path, dataType, payload };
}

export interface ChannelDataRecv {
  /** i8 그대로 (SNR dB × 4) */
  snrX4: number;
  snrDb: number;
  channelIdx: number;
  /** 수신의 path_len: 0xFF = 직접 수신, 그 외 = 플러드로 온 인코딩 값 */
  pathLen: number;
  /** path_len 0xFF 이면 null */
  pathHashMode: number | null;
  /** 직접 수신(0xFF)이면 0, 그 외 path_len & 0x3F */
  hops: number;
  dataType: number;
  dataLen: number;
  payload: Uint8Array;
}

/**
 * 0x1B RESP_CODE_CHANNEL_DATA_RECV (Companion → 앱, BLE TX notify)
 *   [0x1B, snr i8, reserved 2B, channel 1B, path_len 1B, data_type u16LE, data_len 1B, payload data_len B] (헤더 9B)
 */
export function decodeChannelDataRecv(bytes: Uint8Array): ChannelDataRecv {
  if (bytes.length < 9) throw new CodecError('too_short', `0x1B 프레임이 9B 보다 짧습니다 (${bytes.length}B)`);
  if (bytes[0] !== RESP_CHANNEL_DATA_RECV) throw new CodecError('type', `0x1B 프레임이 아닙니다: 0x${bytes[0].toString(16)}`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const snrX4 = dv.getInt8(1);
  const channelIdx = bytes[4];
  const pathLen = bytes[5];
  const dataType = dv.getUint16(6, true);
  const dataLen = bytes[8];
  if (dataType === 0) throw new CodecError('data_type', 'data_type 0x0000 은 금지입니다');
  if (dataLen > MESHCORE_MAX_CHANNEL_DATA) {
    throw new CodecError('too_large', `0x1B data_len ${dataLen}B > ${MESHCORE_MAX_CHANNEL_DATA}B`);
  }
  if (bytes.length !== 9 + dataLen) {
    throw new CodecError('length', `0x1B data_len(${dataLen})과 프레임 길이(${bytes.length}B)가 맞지 않습니다`);
  }
  return {
    snrX4,
    snrDb: snrX4 / 4,
    channelIdx,
    pathLen,
    pathHashMode: pathLen === 0xff ? null : pathLen >> 6,
    hops: pathLen === 0xff ? 0 : pathLen & 0x3f,
    dataType,
    dataLen,
    payload: bytes.subarray(9, 9 + dataLen),
  };
}

/** 0x1B 수신 프레임 생성 — 모의 노드/테스트용 (실제 수신은 Companion이 보낸다) */
export function encodeChannelDataRecv(frame: {
  snrX4?: number;
  snrDb?: number;
  channelIdx: number;
  /** 기본 0xFF (직접 수신) */
  pathLen?: number;
  dataType?: number;
  payload: Uint8Array;
}): Uint8Array {
  const snrX4 = frame.snrX4 !== undefined ? intInRange(frame.snrX4, -128, 127, 'snrX4')
    : intInRange(Math.round((frame.snrDb ?? 0) * 4), -128, 127, 'snrDb');
  const channelIdx = intInRange(frame.channelIdx, 0, 255, 'channelIdx');
  const pathLen = frame.pathLen === undefined ? 0xff : intInRange(frame.pathLen, 0, 255, 'pathLen');
  const dataType = frame.dataType ?? DATA_TYPE_DEV;
  if (!Number.isInteger(dataType) || dataType < DATA_TYPE_MIN || dataType > 0xffff) {
    throw new CodecError('data_type', `data_type 이 범위 밖입니다: 0x${Number(dataType).toString(16)}`);
  }
  const payload = frame.payload;
  if (payload.length > MESHCORE_MAX_CHANNEL_DATA) {
    throw new CodecError('too_large', `0x1B payload 가 ${payload.length}B — 상한 ${MESHCORE_MAX_CHANNEL_DATA}B 초과`);
  }
  const out = new Uint8Array(9 + payload.length);
  const dv = new DataView(out.buffer);
  out[0] = RESP_CHANNEL_DATA_RECV;
  dv.setInt8(1, snrX4);
  out[2] = 0;
  out[3] = 0;
  out[4] = channelIdx;
  out[5] = pathLen;
  dv.setUint16(6, dataType, true);
  out[8] = payload.length;
  out.set(payload, 9);
  return out;
}

// ── (sender_id, seq) 중복 제거: LRU 512 / TTL 5분 (설계 4.4) ────────────────────────────────
/** 패킷 키 = (sender_id << 16) | seq (32비트) */
export function dedupKey(senderId: number, seq: number): number {
  return (((senderId & 0xffff) << 16) | (seq & 0xffff)) >>> 0;
}

export class DuplicateFilter {
  readonly capacity: number;
  readonly ttlMs: number;
  /** key → 처음 본 시각(ms). Map 삽입 순서가 곧 LRU 순서 */
  private readonly entries = new Map<number, number>();

  constructor(opts: { capacity?: number; ttlMs?: number } = {}) {
    this.capacity = opts.capacity ?? DEDUP_CAPACITY;
    this.ttlMs = opts.ttlMs ?? DEDUP_TTL_MS;
  }

  /** true 면 이미 본 패킷(중복 → 폐기), false 면 새 패킷(기록함) */
  isDuplicate(senderId: number, seq: number, nowMs: number = Date.now()): boolean {
    const key = dedupKey(senderId, seq);
    const seenAt = this.entries.get(key);
    if (seenAt !== undefined) {
      if (nowMs - seenAt < this.ttlMs) {
        // LRU 최근 사용으로 올림 (TTL 기산점은 처음 본 시각 그대로)
        this.entries.delete(key);
        this.entries.set(key, seenAt);
        return true;
      }
      this.entries.delete(key);
    }
    if (this.entries.size >= this.capacity) {
      // 먼저 만료된 항목을 걷어내고, 그래도 자리가 없으면 가장 오래 안 쓴 항목을 축출
      for (const [k, t] of this.entries) {
        if (this.entries.size < this.capacity) break;
        if (nowMs - t >= this.ttlMs) this.entries.delete(k);
      }
      while (this.entries.size >= this.capacity) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(key, nowMs);
    return false;
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}
