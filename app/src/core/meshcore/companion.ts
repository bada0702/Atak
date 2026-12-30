/**
 * MeshCore Companion 프로토콜 클라이언트 (PR #10, 설계서 4.3·5.1·5.4).
 *
 *   · 명령 큐: 한 번에 한 명령만 in-flight, 응답 패킷 타입으로 매칭, 기본 타임아웃 5초(SET_CHANNEL 8초)
 *   · 연결/재연결: 초기화 시퀀스 고정(APP_START → SELF_INFO → DEVICE_QUERY → GET_CHANNEL → GET_MESSAGE 소진),
 *     끊기면 지수 백오프(1~60초, +0~20% 지터)로 자동 재연결, 5회 실패 후 수동 재시도
 *   · KR920 소프트 가드: SELF_INFO 의 radio_freq 가 920.0~923.0 MHz 밖이면 0x3E 송신 차단 + 경고
 *   · 채널 시크릿: 16바이트, 제로키·공개 채널 기본키·'#이름' 해시태그 채널 거부. 시크릿은 저장·노출하지 않는다
 *
 * codec.ts 만 실행 시점에 import 한다 (bleTransport 는 타입만). node --test 로 바로 시험 가능.
 */
import {
  CodecError,
  DATA_TYPE_DEV,
  RESP_CHANNEL_DATA_RECV,
  decodeChannelDataRecv,
  decodePacket,
  encodeChannelDataCommand,
  utf8TruncateBytes,
  type ChannelDataRecv,
  type DecodedFrame,
} from './codec.ts';
import type { MeshTransport } from './bleTransport';

// ── 프로토콜 상수 ────────────────────────────────────────────────────────────────────────────
export const CMD = {
  APP_START: 0x01,
  SET_DEVICE_TIME: 0x06,
  GET_MESSAGE: 0x0a,
  GET_BATTERY: 0x14,
  DEVICE_QUERY: 0x16,
  GET_CHANNEL: 0x1f,
  SET_CHANNEL: 0x20,
  SEND_CHANNEL_DATA: 0x3e,
} as const;

export const RSP = {
  PACKET_OK: 0x00,
  PACKET_ERROR: 0x01,
  SELF_INFO: 0x05,
  MSG_SENT: 0x06,
  CONTACT_MSG_RECV: 0x07,
  CHANNEL_MSG_RECV: 0x08,
  NO_MORE_MSGS: 0x0a,
  BATTERY: 0x0c,
  DEVICE_INFO: 0x0d,
  CHANNEL_INFO: 0x12,
  CHANNEL_DATA_RECV: RESP_CHANNEL_DATA_RECV,
  PUSH_ADVERTISEMENT: 0x80,
  PUSH_PATH_UPDATE: 0x81,
  PUSH_ACK: 0x82,
  PUSH_CODE_MSG_WAITING: 0x83,
  PUSH_RAW_DATA: 0x84,
} as const;

/** PACKET_ERROR(0x01) 뒤 오류 코드 (MeshCore Companion) */
export const PACKET_ERROR_NAMES: Record<number, string> = {
  1: 'ERR_CODE_UNSUPPORTED_CMD',
  2: 'ERR_CODE_NOT_FOUND',
  3: 'ERR_CODE_TABLE_FULL',
  4: 'ERR_CODE_BAD_STATE',
  5: 'ERR_CODE_FILE_IO_ERROR',
  6: 'ERR_CODE_ILLEGAL_ARG',
};

/** TABLE_FULL(3)만 "나중에 재시도". ILLEGAL_ARG(6) 등은 영구 실패로 재시도 금지 (설계 4.3) */
export function isRetryablePacketError(code: number | undefined): boolean {
  return code === 3;
}

export const DEFAULT_TIMEOUT_MS = 5000;
export const SET_CHANNEL_TIMEOUT_MS = 8000;

export const DEFAULT_APP_NAME = 'atak';
/** 작전 채널 — 채널 0(공개 채널)은 쓰지 않는다 */
export const DEFAULT_CHANNEL_IDX = 1;
export const DEFAULT_DATA_TYPE = DATA_TYPE_DEV;

/** 대한민국 허용 대역 (LoRaWAN KR920-923 / MeshCore KR 프리셋) — 기본 869.618 MHz 펌웨어는 차단 */
export const KR920_MIN_MHZ = 920.0;
export const KR920_MAX_MHZ = 923.0;

/** MeshCore 공개 채널 기본키 — 사용 금지 (모든 노드가 읽을 수 있음) */
export const PUBLIC_CHANNEL_KEY_HEX = '8b3387e9c5cdea6ac9e5edbaa115cd72';

export const RECONNECT_BASE_MS = 1000;
export const RECONNECT_MAX_MS = 60000;
export const RECONNECT_JITTER = 0.2;
export const MAX_AUTO_RECONNECT_ATTEMPTS = 5;

const MAX_DRAIN_LOOP = 64;

export type CompanionErrorCode =
  | 'timeout'
  | 'disconnected'
  | 'connect_failed'
  | 'packet_error'
  | 'radio_band'
  | 'not_ready'
  | 'secret_length'
  | 'secret_zero'
  | 'secret_public'
  | 'hashtag_channel'
  | 'channel_name'
  | 'channel_idx'
  | 'channel_range'
  | 'write_failed'
  | 'protocol';

export class CompanionError extends Error {
  readonly code: CompanionErrorCode;
  readonly retryable: boolean;
  readonly packetErrorCode?: number;
  readonly packetErrorName?: string;

  constructor(
    code: CompanionErrorCode,
    message: string,
    opts: { retryable?: boolean; packetErrorCode?: number; packetErrorName?: string } = {},
  ) {
    super(message);
    this.name = 'CompanionError';
    this.code = code;
    this.retryable = opts.retryable ?? (code === 'timeout' || code === 'disconnected' || code === 'connect_failed' || code === 'write_failed');
    this.packetErrorCode = opts.packetErrorCode;
    this.packetErrorName = opts.packetErrorName;
  }
}

// ── 응답 파서 ────────────────────────────────────────────────────────────────────────────────
const decoder = new TextDecoder();

function decodeCString(bytes: Uint8Array): string {
  const nul = bytes.indexOf(0);
  const slice = nul >= 0 ? bytes.subarray(0, nul) : bytes;
  return decoder.decode(slice);
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

const PUBLIC_CHANNEL_KEY = hexToBytes(PUBLIC_CHANNEL_KEY_HEX);

export interface SelfInfo {
  advType: number;
  txPower: number;
  maxTxPower: number;
  publicKey: Uint8Array;
  advLat: number;
  advLon: number;
  multiAcks: number;
  advLocPolicy: number;
  telemetryMode: number;
  manualAddContacts: boolean;
  /** MHz (0x05 바이트 48-51, kHz/1000) */
  radioFreqMhz: number;
  /** kHz (바이트 52-55) */
  radioBwKhz: number;
  radioSf: number;
  radioCr: number;
  name: string;
}

/** 0x05 PACKET_SELF_INFO — 최소 58바이트 (헤더 48B + radio 10B + 이름) */
export function parseSelfInfo(data: Uint8Array): SelfInfo {
  if (data.length < 58 || data[0] !== RSP.SELF_INFO) {
    throw new CompanionError('protocol', `SELF_INFO 응답이 올바르지 않습니다 (${data.length}B)`);
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    advType: data[1],
    txPower: data[2],
    maxTxPower: data[3],
    publicKey: data.slice(4, 36),
    advLat: dv.getInt32(36, true) / 1e6,
    advLon: dv.getInt32(40, true) / 1e6,
    multiAcks: data[44],
    advLocPolicy: data[45],
    telemetryMode: data[46],
    manualAddContacts: data[47] > 0,
    radioFreqMhz: dv.getUint32(48, true) / 1000,
    radioBwKhz: dv.getUint32(52, true) / 1000,
    radioSf: data[56],
    radioCr: data[57],
    name: decodeCString(data.subarray(58)),
  };
}

export interface DeviceInfo {
  /** byte 1 */
  fwVer: number;
  /** byte 2 × 2 (fw_ver ≥ 3) */
  maxContacts: number | null;
  /** byte 3 (fw_ver ≥ 3) — 1/8/40 등 빌드별. 하드코딩 금지 */
  maxChannels: number | null;
  blePin: number | null;
  fwBuild: string | null;
  model: string | null;
  ver: string | null;
  repeat: boolean | null;
  pathHashMode: number | null;
}

/** 0x0D DEVICE_INFO — fw_ver(1), max_contacts×2(2), max_channels(3), ble_pin(4-7), 빌드(8-19), 모델(20-59), 버전(60-79) */
export function parseDeviceInfo(data: Uint8Array): DeviceInfo {
  if (data.length < 2 || data[0] !== RSP.DEVICE_INFO) {
    throw new CompanionError('protocol', `DEVICE_INFO 응답이 올바르지 않습니다 (${data.length}B)`);
  }
  const fwVer = data[1];
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let maxContacts: number | null = null;
  let maxChannels: number | null = null;
  let blePin: number | null = null;
  let fwBuild: string | null = null;
  let model: string | null = null;
  let ver: string | null = null;
  let repeat: boolean | null = null;
  let pathHashMode: number | null = null;
  if (fwVer >= 3) {
    if (data.length >= 3) maxContacts = data[2] * 2;
    if (data.length >= 4) maxChannels = data[3];
    if (data.length >= 8) blePin = dv.getUint32(4, true);
    if (data.length > 8) fwBuild = decodeCString(data.subarray(8, Math.min(20, data.length)));
    if (data.length > 20) model = decodeCString(data.subarray(20, Math.min(60, data.length)));
    if (data.length > 60) ver = decodeCString(data.subarray(60, Math.min(80, data.length)));
  }
  if (fwVer >= 9 && data.length > 80) repeat = data[80] !== 0;
  if (fwVer >= 10 && data.length > 81) pathHashMode = data[81];
  return { fwVer, maxContacts, maxChannels, blePin, fwBuild, model, ver, repeat, pathHashMode };
}

export interface ChannelInfo {
  channelIdx: number;
  name: string;
}

/** 0x12 CHANNEL_INFO — [0x12, idx, name 32B(null 종료), secret 16B]. secret 은 의도적으로 반환·보관하지 않는다 */
export function parseChannelInfo(data: Uint8Array): ChannelInfo {
  if (data.length < 34 || data[0] !== RSP.CHANNEL_INFO) {
    throw new CompanionError('protocol', `CHANNEL_INFO 응답이 올바르지 않습니다 (${data.length}B)`);
  }
  return { channelIdx: data[1], name: decodeCString(data.subarray(2, 34)) };
}

export interface BatteryInfo {
  /** mV (0x0C 바이트 1-2 u16LE) */
  millivolts: number;
  usedKb: number | null;
  totalKb: number | null;
}

/** 0x0C BATTERY — [0x0C, mV u16LE, (사용 KB u32, 전체 KB u32)] */
export function parseBatteryInfo(data: Uint8Array): BatteryInfo {
  if (data.length < 3 || data[0] !== RSP.BATTERY) {
    throw new CompanionError('protocol', `BATTERY 응답이 올바르지 않습니다 (${data.length}B)`);
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const millivolts = dv.getUint16(1, true);
  let usedKb: number | null = null;
  let totalKb: number | null = null;
  if (data.length >= 11) {
    usedKb = dv.getUint32(3, true);
    totalKb = dv.getUint32(7, true);
  }
  return { millivolts, usedKb, totalKb };
}

/** KR920 대역 검사: 920.0~923.0 MHz 안이어야 송신 허용 */
export function isKr920Band(freqMhz: number): boolean {
  return Number.isFinite(freqMhz) && freqMhz >= KR920_MIN_MHZ && freqMhz <= KR920_MAX_MHZ;
}

/** SELF_INFO 주파수 검사 — 밖이면 경고 문구(설정 오류), 안이면 null */
export function kr920Warning(selfInfo: Pick<SelfInfo, 'radioFreqMhz'>): string | null {
  if (isKr920Band(selfInfo.radioFreqMhz)) return null;
  return `펌웨어 주파수 ${selfInfo.radioFreqMhz} MHz 가 국내 허용 대역(${KR920_MIN_MHZ}~${KR920_MAX_MHZ} MHz) 밖입니다 — MeshCore 송신을 차단합니다. KR920 대역(권장 922.1 MHz)으로 펌웨어를 설정하세요.`;
}

/** 채널 시크릿 검증: 16B, 제로키 금지, 공개 채널 기본키 금지 */
export function validateChannelSecret(secret: Uint8Array): void {
  if (!(secret instanceof Uint8Array) || secret.length !== 16) {
    throw new CompanionError('secret_length', `채널 시크릿은 16바이트여야 합니다 (실제 ${secret instanceof Uint8Array ? secret.length : typeof secret})`);
  }
  let allZero = true;
  let isPublic = true;
  for (let i = 0; i < 16; i++) {
    if (secret[i] !== 0) allZero = false;
    if (secret[i] !== PUBLIC_CHANNEL_KEY[i]) isPublic = false;
  }
  if (allZero) throw new CompanionError('secret_zero', '전부 0인 채널 시크릿(사실상 공개 채널)은 사용할 수 없습니다');
  if (isPublic) throw new CompanionError('secret_public', 'MeshCore 공개 채널 기본키는 사용할 수 없습니다');
}

/** 채널 이름 검증: 비어 있지 않고 '#이름' 해시태그 채널이 아니어야 한다 (이름만 알면 키가 유도됨) */
export function validateChannelName(name: string): void {
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new CompanionError('channel_name', '채널 이름이 비어 있습니다');
  }
  if (name.trimStart().startsWith('#')) {
    throw new CompanionError('hashtag_channel', '#이름 해시태그 채널은 이름만으로 키가 유도되므로 사용할 수 없습니다');
  }
}

// ── 명령 프레임 빌더 ─────────────────────────────────────────────────────────────────────────
/** 0x01 APP_START — 0x01 + 7바이트 예약(0) + 앱 이름 UTF-8 ("atak") */
export function buildAppStartCommand(appName: string = DEFAULT_APP_NAME): Uint8Array {
  const name = new TextEncoder().encode(appName);
  const out = new Uint8Array(8 + name.length);
  out[0] = CMD.APP_START;
  // 1..7 예약 (0)
  out.set(name, 8);
  return out;
}

/** 0x06 SET_DEVICE_TIME — 0x06 + UTC epoch 초(u32LE) */
export function buildSetDeviceTimeCommand(epochSec: number = Math.floor(Date.now() / 1000)): Uint8Array {
  if (!Number.isInteger(epochSec) || epochSec < 0 || epochSec > 0xffffffff) {
    throw new CompanionError('protocol', `SET_DEVICE_TIME 시각이 범위 밖입니다: ${epochSec}`);
  }
  const out = new Uint8Array(5);
  out[0] = CMD.SET_DEVICE_TIME;
  new DataView(out.buffer).setUint32(1, epochSec, true);
  return out;
}

/** 0x16 0x03 DEVICE_QUERY */
export function buildDeviceQueryCommand(): Uint8Array {
  return new Uint8Array([CMD.DEVICE_QUERY, 0x03]);
}

/** 0x14 GET_BATTERY */
export function buildGetBatteryCommand(): Uint8Array {
  return new Uint8Array([CMD.GET_BATTERY]);
}

/** 0x1F GET_CHANNEL idx */
export function buildGetChannelCommand(channelIdx: number): Uint8Array {
  if (!Number.isInteger(channelIdx) || channelIdx < 0 || channelIdx > 255) {
    throw new CompanionError('channel_idx', `채널 인덱스가 범위 밖입니다: ${channelIdx}`);
  }
  return new Uint8Array([CMD.GET_CHANNEL, channelIdx]);
}

/** 0x0A GET_MESSAGE */
export function buildGetMessageCommand(): Uint8Array {
  return new Uint8Array([CMD.GET_MESSAGE]);
}

/**
 * 0x20 SET_CHANNEL — 50바이트: 0x20 + idx + 이름 32B(null 패딩) + secret 16B
 * 채널 0(공개 채널)은 덮어쓰지 않는다. 제로키·공개키·#이름 채널 거부.
 */
export function buildSetChannelCommand(channelIdx: number, name: string, secret: Uint8Array): Uint8Array {
  if (!Number.isInteger(channelIdx) || channelIdx < 1 || channelIdx > 255) {
    throw new CompanionError('channel_idx', `채널 인덱스는 1..255여야 합니다 (0은 공개 채널이라 쓰지 않음): ${channelIdx}`);
  }
  validateChannelName(name);
  validateChannelSecret(secret);
  const nameBytes = utf8TruncateBytes(name, 32);
  const out = new Uint8Array(50);
  out[0] = CMD.SET_CHANNEL;
  out[1] = channelIdx;
  out.set(nameBytes, 2); // 32B 중 나머지는 0 (null 패딩)
  out.set(secret, 34);
  return out;
}

// ── 재연결 백오프 ────────────────────────────────────────────────────────────────────────────
export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  jitter?: number;
  random?: () => number;
}

/** 지수 백오프 1·2·4·8·16·32·60초 (+0~20% 지터). attempt 0-based */
export function reconnectDelayMs(attempt: number, opts: BackoffOptions = {}): number {
  const baseMs = opts.baseMs ?? RECONNECT_BASE_MS;
  const maxMs = opts.maxMs ?? RECONNECT_MAX_MS;
  const jitter = opts.jitter ?? RECONNECT_JITTER;
  const random = opts.random ?? Math.random;
  const a = Math.max(0, Math.floor(attempt));
  const exp = Math.min(maxMs, baseMs * 2 ** a);
  return Math.round(exp * (1 + jitter * random()));
}

// ── Companion 클라이언트 ─────────────────────────────────────────────────────────────────────
export interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const defaultTimers: TimerApi = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as Parameters<typeof clearTimeout>[0]),
};

export interface CompanionResponse {
  /** 응답 코드 바이트 (0x00 OK, 0x05 SELF_INFO …) */
  type: number;
  /** 응답 프레임 전체 (코드 바이트 포함) */
  data: Uint8Array;
}

export interface CompanionState {
  connected: boolean;
  ready: boolean;
  channelIdx: number;
  channelName: string | null;
  mtu: number | null;
  /** MTU ≥ 171 (0x3E 최대 168B 프레임 전송 가능) */
  mtuOk: boolean | null;
  selfInfo: SelfInfo | null;
  radioBandOk: boolean | null;
  radioWarning: string | null;
  deviceInfo: DeviceInfo | null;
  battery: BatteryInfo | null;
  lastError: string | null;
  queueLength: number;
  inFlight: string | null;
  reconnectAttempts: number;
  needsManualRetry: boolean;
  rxData: number;
  rxBad: number;
  txData: number;
}

export interface CompanionOptions {
  transport: MeshTransport;
  appName?: string;
  /** 작전 채널 인덱스 (기본 1) */
  channelIdx?: number;
  /** data_type (기본 0xFFFF 개발용) */
  dataType?: number;
  defaultTimeoutMs?: number;
  setChannelTimeoutMs?: number;
  autoReconnect?: boolean;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  reconnectJitter?: number;
  maxAutoReconnectAttempts?: number;
  random?: () => number;
  timers?: TimerApi;
  onChannelData?: (recv: ChannelDataRecv, frame: DecodedFrame | null) => void;
  onState?: (state: CompanionState) => void;
}

interface PendingCommand {
  label: string;
  bytes: Uint8Array;
  expect: number[];
  timeoutMs: number;
  resolve: (res: CompanionResponse) => void;
  reject: (err: CompanionError) => void;
  timer: unknown;
  timedOut: boolean;
}

export class CompanionClient {
  readonly transport: MeshTransport;
  readonly appName: string;
  readonly channelIdx: number;
  readonly dataType: number;
  readonly defaultTimeoutMs: number;
  readonly setChannelTimeoutMs: number;
  readonly autoReconnect: boolean;
  readonly maxAutoReconnectAttempts: number;

  onChannelData: ((recv: ChannelDataRecv, frame: DecodedFrame | null) => void) | null;
  onState: ((state: CompanionState) => void) | null;

  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly reconnectJitter: number;
  private readonly random: () => number;
  private readonly timers: TimerApi;

  private queue: PendingCommand[] = [];
  private inFlight: PendingCommand | null = null;
  private connected = false;
  private ready = false;
  private closing = false;
  private mtu: number | null = null;
  private selfInfo: SelfInfo | null = null;
  private radioBandOk: boolean | null = null;
  private radioWarning: string | null = null;
  private deviceInfo: DeviceInfo | null = null;
  private battery: BatteryInfo | null = null;
  private channelName: string | null = null;
  private lastError: string | null = null;
  private reconnectAttempts = 0;
  private needsManualRetry = false;
  private reconnectTimer: unknown = null;
  private rxData = 0;
  private rxBad = 0;
  private txData = 0;
  private messageWaiting = false;
  private draining = false;

  constructor(options: CompanionOptions) {
    this.transport = options.transport;
    this.appName = options.appName ?? DEFAULT_APP_NAME;
    this.channelIdx = options.channelIdx ?? DEFAULT_CHANNEL_IDX;
    this.dataType = options.dataType ?? DEFAULT_DATA_TYPE;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.setChannelTimeoutMs = options.setChannelTimeoutMs ?? SET_CHANNEL_TIMEOUT_MS;
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectBaseMs = options.reconnectBaseMs ?? RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? RECONNECT_MAX_MS;
    this.reconnectJitter = options.reconnectJitter ?? RECONNECT_JITTER;
    this.maxAutoReconnectAttempts = options.maxAutoReconnectAttempts ?? MAX_AUTO_RECONNECT_ATTEMPTS;
    this.random = options.random ?? Math.random;
    this.timers = options.timers ?? defaultTimers;
    this.onChannelData = options.onChannelData ?? null;
    this.onState = options.onState ?? null;
    this.transport.onData = (data) => this.handleData(data);
    this.transport.onDisconnect = () => this.handleTransportDisconnect();
  }

  getState(): CompanionState {
    return {
      connected: this.connected,
      ready: this.ready,
      channelIdx: this.channelIdx,
      channelName: this.channelName,
      mtu: this.mtu,
      mtuOk: this.mtu === null ? null : this.mtu >= 171,
      selfInfo: this.selfInfo ? { ...this.selfInfo, publicKey: this.selfInfo.publicKey.slice() } : null,
      radioBandOk: this.radioBandOk,
      radioWarning: this.radioWarning,
      deviceInfo: this.deviceInfo ? { ...this.deviceInfo } : null,
      battery: this.battery ? { ...this.battery } : null,
      lastError: this.lastError,
      queueLength: this.queue.length,
      inFlight: this.inFlight ? this.inFlight.label : null,
      reconnectAttempts: this.reconnectAttempts,
      needsManualRetry: this.needsManualRetry,
      rxData: this.rxData,
      rxBad: this.rxBad,
      txData: this.txData,
    };
  }

  private notify(): void {
    this.onState?.(this.getState());
  }

  private clearTimer(cmd: PendingCommand): void {
    if (cmd.timer !== null) {
      this.timers.clearTimeout(cmd.timer);
      cmd.timer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      this.timers.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  // ── 연결/초기화/재연결 ──────────────────────────────────────────────────────────────────────
  async connect(options: { initialize?: boolean } = {}): Promise<void> {
    if (this.connected) return;
    this.closing = false;
    this.clearReconnectTimer();
    try {
      await this.transport.connect();
    } catch (err) {
      this.lastError = `connect: ${(err as Error)?.message ?? String(err)}`;
      this.connected = false;
      this.ready = false;
      this.notify();
      if (this.autoReconnect) this.scheduleReconnect();
      throw new CompanionError('connect_failed', `MeshCore BLE 연결 실패: ${(err as Error)?.message ?? String(err)}`);
    }
    this.connected = true;
    this.ready = false;
    this.needsManualRetry = false;
    this.reconnectAttempts = 0;
    try {
      this.mtu = await this.transport.getMtu();
    } catch {
      this.mtu = null;
    }
    this.notify();
    if (options.initialize !== false) {
      await this.initialize();
    }
  }

  /** 연결 직후 고정 초기화 순서 (설계 4.3) */
  async initialize(): Promise<void> {
    if (!this.connected) throw new CompanionError('disconnected', 'MeshCore BLE 연결이 없습니다');
    this.ready = false;
    this.notify();
    try {
      await this.appStart();
      await this.deviceQuery();
      try {
        await this.getChannel(this.channelIdx);
      } catch (err) {
        // 아직 채널이 주입되지 않은 슬롯이면 ERR_CODE_NOT_FOUND(2) 일 수 있다 → 이름 없음으로 두고 계속
        if (err instanceof CompanionError && err.code === 'packet_error' && err.packetErrorCode === 2) {
          this.channelName = null;
        } else {
          throw err;
        }
      }
      try {
        await this.getBattery();
      } catch {
        // 배터리는 상태 표시용 — 실패해도 초기화를 막지 않는다
      }
      await this.drainMessages();
      if (!this.connected) throw new CompanionError('disconnected', '초기화 중 MeshCore BLE 연결이 끊어졌습니다');
      this.ready = true;
      this.notify();
      if (this.messageWaiting) {
        // 초기화 막바지(ready 되기 전)에 0x83 이 먼저 와 있으면 지금 소진한다
        this.drainMessages().catch((err: unknown) => {
          this.lastError = `GET_MESSAGE: ${(err as Error)?.message ?? String(err)}`;
          this.notify();
        });
      }
    } catch (err) {
      this.lastError = `initialize: ${(err as Error)?.message ?? String(err)}`;
      this.ready = false;
      this.notify();
      throw err;
    }
  }

  /** 사용자가 연결을 끊는다 — 자동 재연결을 멈추고 큐·in-flight 를 실패 처리 */
  async disconnect(): Promise<void> {
    this.closing = true;
    this.clearReconnectTimer();
    const err = new CompanionError('disconnected', '사용자가 MeshCore BLE 연결을 끊었습니다');
    this.connected = false;
    this.ready = false;
    this.failAllPending(err);
    try {
      await this.transport.disconnect();
    } catch {
      // 이미 끊겼을 수 있음
    }
    this.notify();
  }

  /** 수동 재시도 — 자동 재연결 한도를 초기화하고 바로 연결한다 */
  async reconnectNow(): Promise<void> {
    this.closing = false;
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    this.needsManualRetry = false;
    await this.connect();
  }

  private scheduleReconnect(): void {
    if (!this.autoReconnect || this.closing || this.reconnectTimer !== null) return;
    if (this.reconnectAttempts >= this.maxAutoReconnectAttempts) {
      this.needsManualRetry = true;
      this.notify();
      return;
    }
    const delay = reconnectDelayMs(this.reconnectAttempts, {
      baseMs: this.reconnectBaseMs,
      maxMs: this.reconnectMaxMs,
      jitter: this.reconnectJitter,
      random: this.random,
    });
    this.reconnectAttempts += 1;
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => {
        // 실패하면 connect 안의 scheduleReconnect 가 다음 백오프를 잡는다
      });
    }, delay);
    this.notify();
  }

  private failAllPending(err: CompanionError): void {
    const cmd = this.inFlight;
    this.inFlight = null;
    if (cmd) {
      this.clearTimer(cmd);
      cmd.reject(err);
    }
    const queued = this.queue.splice(0);
    for (const q of queued) q.reject(err);
  }

  private handleTransportDisconnect(): void {
    if (!this.connected) return;
    this.connected = false;
    this.ready = false;
    this.lastError = 'BLE 연결이 끊어졌습니다';
    this.failAllPending(new CompanionError('disconnected', 'MeshCore BLE 연결이 끊어졌습니다', { retryable: true }));
    this.notify();
    if (!this.closing && this.autoReconnect) this.scheduleReconnect();
  }

  // ── 명령 큐 (단일 in-flight) ────────────────────────────────────────────────────────────────
  private exec(label: string, bytes: Uint8Array, expect: number[], timeoutMs: number): Promise<CompanionResponse> {
    if (!this.connected) {
      return Promise.reject(new CompanionError('disconnected', `${label}: MeshCore BLE 연결이 없습니다`));
    }
    return new Promise<CompanionResponse>((resolve, reject) => {
      this.queue.push({ label, bytes, expect, timeoutMs, resolve, reject, timer: null, timedOut: false });
      this.notify();
      this.pump();
    });
  }

  private pump(): void {
    if (this.inFlight || !this.connected) return;
    const cmd = this.queue.shift();
    if (!cmd) {
      this.notify();
      return;
    }
    this.inFlight = cmd;
    cmd.timer = this.timers.setTimeout(() => this.onTimeout(cmd), cmd.timeoutMs);
    this.transport.write(cmd.bytes).catch((err: unknown) => this.onWriteError(cmd, err));
    this.notify();
  }

  private onTimeout(cmd: PendingCommand): void {
    if (this.inFlight !== cmd) return;
    cmd.timer = null;
    cmd.timedOut = true;
    this.inFlight = null;
    this.lastError = `${cmd.label}: 응답 시간 초과 (${cmd.timeoutMs}ms)`;
    cmd.reject(new CompanionError('timeout', `${cmd.label}: 응답 시간 초과 (${cmd.timeoutMs}ms)`, { retryable: true }));
    this.notify();
    this.pump();
  }

  private onWriteError(cmd: PendingCommand, err: unknown): void {
    if (this.inFlight !== cmd) return;
    this.clearTimer(cmd);
    this.inFlight = null;
    this.lastError = `${cmd.label}: BLE 쓰기 실패 — ${(err as Error)?.message ?? String(err)}`;
    cmd.reject(new CompanionError('write_failed', `${cmd.label}: BLE 쓰기 실패 — ${(err as Error)?.message ?? String(err)}`, { retryable: true }));
    this.notify();
    this.pump();
  }

  private handleData(data: Uint8Array): void {
    if (!(data instanceof Uint8Array)) data = new Uint8Array(data as ArrayBuffer);
    if (data.length === 0) return;
    const code = data[0];
    // 푸시(0x80~0xFF)는 명령 응답이 아니다
    if (code >= 0x80) {
      this.handlePush(code, data);
      return;
    }
    const cmd = this.inFlight;
    if (!cmd) return; // 응답을 기다리는 명령이 없으면(늦게 온 응답 등) 버린다
    if (code === RSP.PACKET_ERROR) {
      const errCode = data.length > 1 ? data[1] : undefined;
      const name = errCode !== undefined ? (PACKET_ERROR_NAMES[errCode] ?? `ERR_${errCode}`) : 'ERR_UNKNOWN';
      this.clearTimer(cmd);
      this.inFlight = null;
      this.lastError = `${cmd.label}: ${name}${errCode !== undefined ? `(${errCode})` : ''}`;
      cmd.reject(new CompanionError('packet_error', `${cmd.label}: ${name}${errCode !== undefined ? ` (${errCode})` : ''}`, {
        retryable: isRetryablePacketError(errCode),
        packetErrorCode: errCode,
        packetErrorName: name,
      }));
      this.notify();
      this.pump();
      return;
    }
    if (!cmd.expect.includes(code)) return; // 현재 명령의 응답 패킷 타입이 아니면 매칭하지 않는다
    this.clearTimer(cmd);
    this.inFlight = null;
    cmd.resolve({ type: code, data });
    this.notify();
    this.pump();
  }

  private handlePush(code: number, _data: Uint8Array): void {
    if (code === RSP.PUSH_CODE_MSG_WAITING) {
      // 0x83 PUSH_CODE_MSG_WAITING → 0x0A GET_MESSAGE 폴링 루프
      this.messageWaiting = true;
      if (this.draining || !this.connected) return;
      if (!this.ready) return; // 초기화 중이면 initialize() 의 drainMessages 가 처리한다
      this.drainMessages().catch((err: unknown) => {
        this.lastError = `GET_MESSAGE: ${(err as Error)?.message ?? String(err)}`;
        this.notify();
      });
    }
  }

  // ── 프로토콜 명령 ───────────────────────────────────────────────────────────────────────────
  /** 0x01 APP_START → 0x05 SELF_INFO. 라디오 주파수를 검사해 KR920 밖이면 송신 차단 상태로 둔다 */
  async appStart(): Promise<SelfInfo> {
    const res = await this.exec('APP_START', buildAppStartCommand(this.appName), [RSP.SELF_INFO], this.defaultTimeoutMs);
    const info = parseSelfInfo(res.data);
    this.selfInfo = info;
    this.radioBandOk = isKr920Band(info.radioFreqMhz);
    this.radioWarning = kr920Warning(info);
    if (!this.radioBandOk) this.lastError = this.radioWarning;
    this.notify();
    return info;
  }

  /** 0x16 0x03 DEVICE_QUERY → 0x0D DEVICE_INFO */
  async deviceQuery(): Promise<DeviceInfo> {
    const res = await this.exec('DEVICE_QUERY', buildDeviceQueryCommand(), [RSP.DEVICE_INFO], this.defaultTimeoutMs);
    const info = parseDeviceInfo(res.data);
    this.deviceInfo = info;
    this.notify();
    return info;
  }

  /** 0x06 SET_DEVICE_TIME — 노드 시계를 UTC epoch 초로 맞춘다 */
  async setDeviceTime(epochSec: number = Math.floor(Date.now() / 1000)): Promise<void> {
    await this.exec('SET_DEVICE_TIME', buildSetDeviceTimeCommand(epochSec), [RSP.PACKET_OK], this.defaultTimeoutMs);
  }

  /** 0x1F GET_CHANNEL → 0x12 CHANNEL_INFO (이름만 확인, secret 은 받지 않는다) */
  async getChannel(channelIdx: number = this.channelIdx): Promise<ChannelInfo> {
    const res = await this.exec('GET_CHANNEL', buildGetChannelCommand(channelIdx), [RSP.CHANNEL_INFO], this.defaultTimeoutMs);
    const info = parseChannelInfo(res.data);
    if (channelIdx === this.channelIdx) this.channelName = info.name || null;
    this.notify();
    return info;
  }

  /** 0x14 GET_BATTERY → 0x0C BATTERY */
  async getBattery(): Promise<BatteryInfo> {
    const res = await this.exec('GET_BATTERY', buildGetBatteryCommand(), [RSP.BATTERY], this.defaultTimeoutMs);
    const info = parseBatteryInfo(res.data);
    this.battery = info;
    this.notify();
    return info;
  }

  /**
   * 0x20 SET_CHANNEL — 채널 슬롯에 이름과 16B secret 주입 (타임아웃 8초).
   * 제로키·공개키·#이름 채널 거부, max_channels 는 DEVICE_INFO 에서 읽은 실제 값으로 검증.
   */
  async setChannel(channelIdx: number, name: string, secret: Uint8Array): Promise<void> {
    const cmd = buildSetChannelCommand(channelIdx, name, secret); // 검증 포함 (channel 0, secret, #이름)
    const maxChannels = this.deviceInfo?.maxChannels;
    if (maxChannels != null && channelIdx >= maxChannels) {
      throw new CompanionError('channel_range', `이 기기의 채널 수는 ${maxChannels}개입니다 — 채널 ${channelIdx}은 범위 밖`);
    }
    await this.exec('SET_CHANNEL', cmd, [RSP.PACKET_OK], this.setChannelTimeoutMs);
    if (channelIdx === this.channelIdx) this.channelName = name;
    this.notify();
  }

  /**
   * 0x3E SEND_CHANNEL_DATA — Atak 프레임(payload ≤ 163B)을 채널로 보낸다.
   * KR920 대역 밖이면 차단(radio_band), 채널 0 금지, payload 164B 이상은 CodecError('too_large').
   */
  async sendChannelData(
    payload: Uint8Array,
    opts: { channelIdx?: number; dataType?: number; timeoutMs?: number } = {},
  ): Promise<void> {
    if (!this.connected) throw new CompanionError('disconnected', 'SEND_CHANNEL_DATA: MeshCore BLE 연결이 없습니다');
    const channelIdx = opts.channelIdx ?? this.channelIdx;
    if (channelIdx === 0) throw new CompanionError('channel_idx', '채널 0은 공개 채널입니다 — 사용하지 않습니다');
    if (!this.selfInfo) {
      throw new CompanionError('not_ready', 'SELF_INFO 가 없어 라디오 대역을 확인할 수 없습니다 — APP_START 를 먼저 실행하세요');
    }
    if (!this.radioBandOk) {
      throw new CompanionError('radio_band', this.radioWarning ?? `주파수 ${this.selfInfo.radioFreqMhz} MHz 가 KR920(${KR920_MIN_MHZ}~${KR920_MAX_MHZ} MHz) 밖이라 송신을 차단합니다`);
    }
    const dataType = opts.dataType ?? this.dataType;
    let frame: Uint8Array;
    try {
      frame = encodeChannelDataCommand({ channelIdx, dataType, payload });
    } catch (err) {
      if (err instanceof CodecError) throw err;
      throw new CompanionError('protocol', `0x3E 프레임 생성 실패: ${(err as Error)?.message ?? String(err)}`);
    }
    await this.exec('SEND_CHANNEL_DATA', frame, [RSP.PACKET_OK], opts.timeoutMs ?? this.defaultTimeoutMs);
    this.txData += 1;
    this.notify();
  }

  /** 0x0A GET_MESSAGE 를 0x0A NO_MORE_MSGS 까지 반복. 0x1B CHANNEL_DATA_RECV 는 코덱으로 디코드해 onChannelData 로 넘긴다 */
  async drainMessages(): Promise<void> {
    if (!this.connected) return;
    if (this.draining) {
      this.messageWaiting = true;
      return;
    }
    this.draining = true;
    try {
      do {
        this.messageWaiting = false;
        for (let n = 0; n < MAX_DRAIN_LOOP; n++) {
          if (!this.connected) return;
          let res: CompanionResponse;
          try {
            res = await this.exec(
              'GET_MESSAGE',
              buildGetMessageCommand(),
              [RSP.CHANNEL_DATA_RECV, RSP.CHANNEL_MSG_RECV, RSP.CONTACT_MSG_RECV, RSP.NO_MORE_MSGS],
              this.defaultTimeoutMs,
            );
          } catch (err) {
            // 수신 큐가 비어 NOT_FOUND 로 끝나는 펌웨어도 있다 → 정상 종료. 그 밖의 오류는 초기화 실패로 올린다
            if (err instanceof CompanionError && err.code === 'packet_error') break;
            throw err;
          }
          if (res.type === RSP.CHANNEL_DATA_RECV) {
            this.handleChannelData(res.data);
          }
          // 0x08/0x07(텍스트·연락처 메시지)은 v1 미사용 — 큐만 소진한다
          if (res.type !== RSP.CHANNEL_DATA_RECV && res.type !== RSP.CHANNEL_MSG_RECV && res.type !== RSP.CONTACT_MSG_RECV) break;
        }
      } while (this.messageWaiting && this.connected);
    } finally {
      this.draining = false;
    }
  }

  private handleChannelData(data: Uint8Array): void {
    let recv: ChannelDataRecv;
    try {
      recv = decodeChannelDataRecv(data);
    } catch {
      this.rxBad += 1;
      this.notify();
      return;
    }
    if (recv.dataType !== this.dataType) return; // 다른 용도의 데이터그램
    let frame: DecodedFrame | null = null;
    try {
      frame = decodePacket(recv.payload);
    } catch (err) {
      if (err instanceof CodecError) {
        this.rxBad += 1;
        this.lastError = `수신 프레임 폐기: ${err.message}`;
        this.notify();
        return;
      }
      throw err;
    }
    this.rxData += 1;
    this.notify();
    this.onChannelData?.(recv, frame);
  }
}
