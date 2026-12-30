/**
 * MeshCore 서비스 — CompanionClient(BLE) + LinkRouter + outbox 폴백을 앱 전체에서 하나로 묶는다 (PR #11).
 *
 *   · 기본값은 꺼짐(미연결) — LTE 동작은 전혀 바뀌지 않는다.
 *   · 설정(deviceId·channelIdx·senderId·autoReconnect)만 localStorage 에 저장한다.
 *     **채널 secret 은 저장하지 않는다** (SET_CHANNEL 로 노드에 주입한 뒤 버린다).
 *   · 노드 상태(연결·KR920 대역·배터리·SNR·홉·재연결)를 구독자(HUD·Settings)에게 알린다.
 *
 * React 에 의존하지 않는다. UI 는 subscribe()/snapshot() 을 useSyncExternalStore 로 읽는다.
 */
import {
  encodePacket, companionBatteryPctFromMillivolts, type ChannelDataRecv, type DecodedFrame,
} from './codec.ts';
import {
  CompanionClient, CompanionError, DEFAULT_CHANNEL_IDX, DEFAULT_DATA_TYPE, KR920_MAX_MHZ, KR920_MIN_MHZ,
  MAX_AUTO_RECONNECT_ATTEMPTS, validateChannelSecret,
  type CompanionState,
} from './companion.ts';
import {
  CapacitorBleTransport, type MeshTransport, type MeshcoreBleDevice,
} from './bleTransport.ts';
import {
  AckRetransmitter, ackKey, type LinkMode, type LinkRouter,
} from './linkRouter.ts';
import {
  MESH_BLOCK_KO, buildPositionPacket, encodeMeshEntry,
  type MeshOutboxEntry, type MeshPosReport, type MeshSendResult,
} from './meshcoreTransport.ts';

const CONFIG_KEY = 'atak_meshcore_v1';

export interface MeshCoreConfig {
  deviceId: string | null;
  deviceName: string | null;
  /** 작전 채널 인덱스 — 1부터 (0은 공개 채널, 금지) */
  channelIdx: number;
  /** 게이트웨이 발급 노드 ID (u16). 0xFFFF = 미배정(표시 전용) */
  senderId: number;
  autoReconnect: boolean;
}

export const DEFAULT_MESH_CONFIG: MeshCoreConfig = {
  deviceId: null, deviceName: null, channelIdx: DEFAULT_CHANNEL_IDX, senderId: 0xffff, autoReconnect: true,
};

export interface MeshStatus {
  /** 기기 선택·연결 이력이 있는가 */
  configured: boolean;
  connecting: boolean;
  connected: boolean;
  ready: boolean;
  deviceName: string | null;
  model: string | null;
  fwVer: number | null;
  fwVersion: string | null;
  maxChannels: number | null;
  channelIdx: number;
  channelName: string | null;
  mtu: number | null;
  mtuOk: boolean | null;
  /** KR920(920~923 MHz) 대역 정상 여부 — null = 아직 확인 전 */
  bandOk: boolean | null;
  bandWarning: string | null;
  radioFreqMhz: number | null;
  radioBwKhz: number | null;
  radioSf: number | null;
  radioCr: number | null;
  batteryMv: number | null;
  batteryPct: number | null;
  /** 마지막 수신 데이터그램 SNR (dB) */
  snrDb: number | null;
  /** 마지막 수신 홉 수 (0 = 직접) */
  hops: number | null;
  /** 보내지 못하고 ACK 대기 중인 패킷 수 */
  queueLen: number;
  reconnectAttempts: number;
  maxReconnectAttempts: number;
  autoReconnect: boolean;
  needsManualRetry: boolean;
  lastError: string | null;
  senderId: number;
  /** router 가 붙어 있으면 현재 링크 모드 */
  mode: LinkMode;
}

export interface MeshSnapshot {
  status: MeshStatus;
  config: MeshCoreConfig;
}

export type { MeshSendResult };

interface PendingAck {
  entry: MeshOutboxEntry;
  bytes: Uint8Array;
  senderId: number;
  seq: number;
  timeMs: number;
  sos: boolean;
}

function loadConfig(): MeshCoreConfig {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_MESH_CONFIG };
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return { ...DEFAULT_MESH_CONFIG };
    const v = JSON.parse(raw) as Partial<MeshCoreConfig>;
    const channelIdx = Number.isInteger(v.channelIdx) && (v.channelIdx as number) >= 1 ? (v.channelIdx as number) : DEFAULT_CHANNEL_IDX;
    const senderId = Number.isInteger(v.senderId) && (v.senderId as number) >= 0 && (v.senderId as number) <= 0xffff
      ? (v.senderId as number) : 0xffff;
    return {
      deviceId: typeof v.deviceId === 'string' && v.deviceId ? v.deviceId : null,
      deviceName: typeof v.deviceName === 'string' && v.deviceName ? v.deviceName : null,
      channelIdx,
      senderId,
      autoReconnect: v.autoReconnect !== false,
    };
  } catch {
    return { ...DEFAULT_MESH_CONFIG };
  }
}

/** 16바이트(32 hex) secret 문자열 → 바이트. 형식이 틀리면 오류 메시지 */
export function parseSecretHex(input: string): { ok: true; bytes: Uint8Array } | { ok: false; reason: string } {
  const clean = input.replace(/[\s:_-]/g, '').toLowerCase();
  if (!/^[0-9a-f]*$/.test(clean)) return { ok: false, reason: '16진수(0-9, a-f)만 넣으세요' };
  if (clean.length !== 32) return { ok: false, reason: `16바이트(32자리 16진수)여야 합니다 — 지금 ${clean.length}자리` };
  const bytes = new Uint8Array(16);
  for (let i = 0; i < 16; i++) bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  try {
    validateChannelSecret(bytes); // 제로키·공개 채널 기본키 거부
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, bytes };
}

export class MeshCoreService {
  private config: MeshCoreConfig;
  private client: CompanionClient | null = null;
  private transport: MeshTransport | null = null;
  private router: LinkRouter | null = null;
  private routerUnsub: (() => void) | null = null;
  private connecting = false;
  private seq = 0;
  private snrDb: number | null = null;
  private hops: number | null = null;
  private lastState: CompanionState | null = null;
  private readonly listeners = new Set<() => void>();
  private snapshotCache: MeshSnapshot | null = null;
  private readonly pendingAck = new Map<string, PendingAck>();
  private retransmitter: AckRetransmitter;
  private ackFailedHandler: ((entry: MeshOutboxEntry, key: string) => void) | null = null;
  private packetHandler: ((recv: ChannelDataRecv, frame: DecodedFrame) => void) | null = null;

  constructor() {
    this.config = loadConfig();
    this.retransmitter = this.newRetransmitter();
  }

  private newRetransmitter(): AckRetransmitter {
    return new AckRetransmitter({
      resend: (key, attempt) => { void this.resendPending(key, attempt); },
      onGiveUp: (key) => {
        const p = this.pendingAck.get(key);
        if (!p) return;
        this.pendingAck.delete(key);
        this.ackFailedHandler?.(p.entry, key);
        this.emit();
      },
    });
  }

  // ── 구독/스냅샷 ────────────────────────────────────────────────────────────────────────────
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  getSnapshot = (): MeshSnapshot => {
    if (!this.snapshotCache) this.snapshotCache = { status: this.buildStatus(), config: { ...this.config } };
    return this.snapshotCache;
  };

  private emit(): void {
    this.snapshotCache = null;
    for (const fn of this.listeners) fn();
  }

  attachRouter(router: LinkRouter | null): void {
    this.routerUnsub?.();
    this.routerUnsub = null;
    this.router = router;
    if (router) this.routerUnsub = router.subscribe(() => this.emit());
    this.emit();
  }

  setAckFailedHandler(fn: ((entry: MeshOutboxEntry, key: string) => void) | null): void {
    this.ackFailedHandler = fn;
  }

  setPacketHandler(fn: ((recv: ChannelDataRecv, frame: DecodedFrame) => void) | null): void {
    this.packetHandler = fn;
  }

  private buildStatus(): MeshStatus {
    const s = this.lastState;
    const info = s?.selfInfo ?? null;
    const dev = s?.deviceInfo ?? null;
    const mv = s?.battery?.millivolts ?? null;
    const pct = companionBatteryPctFromMillivolts(mv);
    return {
      configured: !!this.config.deviceId,
      connecting: this.connecting,
      connected: !!s?.connected,
      ready: !!s?.ready,
      deviceName: this.config.deviceName ?? info?.name ?? null,
      model: dev?.model ?? null,
      fwVer: dev?.fwVer ?? null,
      fwVersion: dev?.ver ?? null,
      maxChannels: dev?.maxChannels ?? null,
      channelIdx: this.config.channelIdx,
      channelName: s?.channelName ?? null,
      mtu: s?.mtu ?? null,
      mtuOk: s?.mtuOk ?? null,
      bandOk: s?.radioBandOk ?? null,
      bandWarning: s?.radioWarning ?? null,
      radioFreqMhz: info?.radioFreqMhz ?? null,
      radioBwKhz: info?.radioBwKhz ?? null,
      radioSf: info?.radioSf ?? null,
      radioCr: info?.radioCr ?? null,
      batteryMv: mv,
      batteryPct: pct === 255 ? null : pct,
      snrDb: this.snrDb,
      hops: this.hops,
      queueLen: this.pendingAck.size + (s?.queueLength ?? 0),
      reconnectAttempts: s?.reconnectAttempts ?? 0,
      maxReconnectAttempts: MAX_AUTO_RECONNECT_ATTEMPTS,
      autoReconnect: this.config.autoReconnect,
      needsManualRetry: s?.needsManualRetry ?? false,
      lastError: s?.lastError ?? null,
      senderId: this.config.senderId,
      mode: this.router?.currentMode ?? 'lte',
    };
  }

  // ── 설정 ──────────────────────────────────────────────────────────────────────────────────
  private saveConfig(): void {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(CONFIG_KEY, JSON.stringify(this.config));
    } catch {
      // 저장 실패해도 메모리 설정으로 동작
    }
    this.emit();
  }

  setSenderId(senderId: number): void {
    if (!Number.isInteger(senderId) || senderId < 0 || senderId > 0xffff) return;
    this.config = { ...this.config, senderId };
    this.saveConfig();
  }

  setAutoReconnect(autoReconnect: boolean): void {
    this.config = { ...this.config, autoReconnect };
    this.saveConfig();
  }

  // ── BLE 연결/해제 ──────────────────────────────────────────────────────────────────────────
  /** 기기 선택 대화상자 (Capacitor BLE). 웹에서는 플러그인이 없어 오류를 던진다 */
  async pickDevice(): Promise<MeshcoreBleDevice | null> {
    return CapacitorBleTransport.requestDevice();
  }

  /**
   * 연결. device 를 주면 그 기기를 기억한다. 테스트/모의에서는 transport 를 직접 넘길 수 있다.
   * 성공하면 router 에 MeshCore 상태를 알리고 true.
   */
  async connect(device?: MeshcoreBleDevice | null, opts: { transport?: MeshTransport } = {}): Promise<MeshSendResult> {
    if (this.connecting) return { ok: false, reason: '연결 중입니다' };
    const deviceId = device?.deviceId ?? this.config.deviceId;
    if (!deviceId && !opts.transport) return { ok: false, reason: 'MeshCore 기기를 먼저 고르세요 (스캔)' };
    if (deviceId) {
      this.config = { ...this.config, deviceId, deviceName: device?.name ?? this.config.deviceName ?? null };
      this.saveConfig();
    }
    await this.teardown();
    this.connecting = true;
    this.emit();
    try {
      const transport = opts.transport ?? new CapacitorBleTransport(device ? { deviceId: device.deviceId, name: device.name } : this.config.deviceId!);
      this.transport = transport;
      const client = new CompanionClient({
        transport,
        channelIdx: this.config.channelIdx,
        dataType: DEFAULT_DATA_TYPE,
        autoReconnect: this.config.autoReconnect,
        onState: (st) => this.handleCompanionState(st),
        onChannelData: (recv, frame) => this.handleIncoming(recv, frame),
      });
      this.client = client;
      this.lastState = client.getState();
      await client.connect();
      this.lastState = client.getState();
      this.syncRouterMesh();
      this.emit();
      return { ok: true };
    } catch (err) {
      const reason = err instanceof CompanionError || err instanceof Error ? err.message : String(err);
      this.lastState = this.client?.getState() ?? { ...(this.lastState as CompanionState), connected: false, ready: false, lastError: reason };
      this.syncRouterMesh();
      this.emit();
      return { ok: false, reason };
    } finally {
      this.connecting = false;
      this.emit();
    }
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    this.retransmitter.dispose();
    this.retransmitter = this.newRetransmitter();
    this.pendingAck.clear();
    if (client) {
      try { await client.disconnect(); } catch { /* 이미 끊김 */ }
    }
    this.client = null;
    this.lastState = client?.getState() ?? this.lastState;
    if (this.lastState) this.lastState = { ...this.lastState, connected: false, ready: false, lastError: null, radioWarning: null, radioBandOk: null };
    this.syncRouterMesh();
    this.emit();
  }

  /** 수동 재시도 (자동 재연결 한도 소진 뒤) */
  async reconnectNow(): Promise<MeshSendResult> {
    if (!this.client) return this.connect();
    try {
      await this.client.reconnectNow();
      this.lastState = this.client.getState();
      this.syncRouterMesh();
      this.emit();
      return { ok: true };
    } catch (err) {
      this.lastState = this.client.getState();
      this.syncRouterMesh();
      this.emit();
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  private async teardown(): Promise<MeshTransport | null> {
    if (this.client) {
      try { await this.client.disconnect(); } catch { /* 무시 */ }
      this.client = null;
    }
    const prev = this.transport;
    this.transport = null;
    this.pendingAck.clear();
    return prev;
  }

  private handleCompanionState(st: CompanionState): void {
    this.lastState = st;
    this.syncRouterMesh();
    this.emit();
  }

  private syncRouterMesh(): void {
    if (!this.router) return;
    const st = this.lastState;
    this.router.setMeshState({
      connected: !!(st?.connected && st?.ready),
      bandOk: st?.radioBandOk ?? null,
    });
  }

  // ── 채널 주입 ──────────────────────────────────────────────────────────────────────────────
  /**
   * 채널 슬롯에 이름·16B secret 을 주입한다 (0x20 SET_CHANNEL). 채널 0 금지, max_channels 검증.
   * secret 은 노드에 쓰고 나면 어디에도 저장하지 않는다.
   */
  async applyChannel(channelIdx: number, name: string, secretHex: string): Promise<MeshSendResult> {
    const client = this.client;
    if (!client || !this.lastState?.connected) return { ok: false, reason: 'MeshCore 노드에 먼저 연결하세요' };
    if (!Number.isInteger(channelIdx) || channelIdx < 1) return { ok: false, reason: '채널 인덱스는 1부터입니다 (0 = 공개 채널, 사용 금지)' };
    const max = this.lastState.deviceInfo?.maxChannels ?? null;
    if (max != null && channelIdx >= max) {
      return { ok: false, reason: `이 기기의 채널 수는 ${max}개입니다 — 채널 ${channelIdx}은 범위 밖(1~${max - 1})` };
    }
    const cleanName = name.trim();
    if (!cleanName) return { ok: false, reason: '채널 이름을 넣으세요' };
    if (cleanName.startsWith('#')) return { ok: false, reason: "'#이름' 해시태그 채널은 키를 누구나 유도할 수 있어 쓸 수 없습니다" };
    const parsed = parseSecretHex(secretHex);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    try {
      await client.setChannel(channelIdx, cleanName, parsed.bytes);
      const idxChanged = channelIdx !== this.config.channelIdx;
      this.config = { ...this.config, channelIdx };
      this.saveConfig();
      if (idxChanged) {
        // 활성 채널이 바뀌면 새 채널 인덱스로 다시 초기화한다 (모의 전송이면 그 전송을 그대로 재사용)
        const prevTransport = await this.teardown();
        this.lastState = null;
        this.emit();
        const reuse = prevTransport && !(prevTransport instanceof CapacitorBleTransport) ? { transport: prevTransport } : {};
        return this.connect(null, reuse);
      }
      this.lastState = client.getState();
      this.emit();
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  // ── 송신 ──────────────────────────────────────────────────────────────────────────────────
  private nextSeq(): number {
    this.seq = (this.seq + 1) & 0xffff;
    return this.seq;
  }

  private canSend(): { ok: true } | { ok: false; reason: string } {
    const st = this.lastState;
    if (!this.client || !st?.connected || !st?.ready) return { ok: false, reason: 'MeshCore 미연결' };
    if (st.radioBandOk === false) return { ok: false, reason: st.radioWarning || `주파수가 KR920(${KR920_MIN_MHZ}~${KR920_MAX_MHZ} MHz) 밖` };
    return { ok: true };
  }

  /** outbox 항목을 메시로 보낸다 (outbox 폴백 브리지 구현) */
  async sendEntry(entry: MeshOutboxEntry): Promise<MeshSendResult> {
    const ok = this.canSend();
    if (!ok.ok) return ok;
    const client = this.client!;
    const seq = this.nextSeq();
    const meta = { senderId: this.config.senderId, seq, timeMs: Date.now() };
    const enc = encodeMeshEntry(entry, meta);
    if (!enc.ok) {
      return { ok: false, reason: `${MESH_BLOCK_KO[enc.reason]}${enc.detail && enc.detail !== MESH_BLOCK_KO[enc.reason] ? ` (${enc.detail})` : ''}` };
    }
    try {
      await client.sendChannelData(enc.bytes);
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    if (enc.needsAck) {
      const key = ackKey(this.config.senderId, seq);
      this.pendingAck.set(key, { entry, bytes: enc.bytes, senderId: this.config.senderId, seq, timeMs: meta.timeMs, sos: enc.packet.kind === 'sos' });
      this.retransmitter.track(key, { sos: enc.packet.kind === 'sos' });
    }
    this.lastState = client.getState();
    this.emit();
    return { ok: true };
  }

  /** 위치 보고(0x01) — ACK 없음 (다음 주기로 대체) */
  async sendPosition(p: MeshPosReport): Promise<boolean> {
    const ok = this.canSend();
    if (!ok.ok) return false;
    const packet = buildPositionPacket(p);
    const seq = this.nextSeq();
    try {
      const bytes = encodePacket(packet, { senderId: this.config.senderId, seq, timeMs: Date.now() });
      await this.client!.sendChannelData(bytes);
      this.lastState = this.client!.getState();
      this.emit();
      return true;
    } catch {
      return false;
    }
  }

  private async resendPending(key: string, attempt: number): Promise<void> {
    const p = this.pendingAck.get(key);
    if (!p || !this.client || !this.client.getState().ready) return;
    // 같은 seq, RETX 플래그 (attempt = 1..N)
    const enc = encodeMeshEntry(p.entry, { senderId: p.senderId, seq: p.seq, timeMs: p.timeMs, retransmit: true });
    if (!enc.ok) return;
    void attempt;
    try {
      await this.client.sendChannelData(enc.bytes);
      this.emit();
    } catch {
      // 다음 간격에 다시 시도
    }
  }

  // ── 수신 ──────────────────────────────────────────────────────────────────────────────────
  private handleIncoming(recv: ChannelDataRecv, frame: DecodedFrame | null): void {
    this.snrDb = recv.snrDb;
    this.hops = recv.hops;
    if (!frame) {
      this.emit();
      return;
    }
    // 중복 제거 (sender_id, seq) — 같은 패킷 재전송은 한 번만 처리
    if (this.router?.isDuplicatePacket(frame.header.senderId, frame.header.seq)) {
      this.emit();
      return;
    }
    const p = frame.packet;
    if (p.kind === 'ack') {
      const key = ackKey(p.ackSender, p.ackSeq);
      this.retransmitter.acknowledge(key);
      this.pendingAck.delete(key);
      if (p.ackStatus === 1) this.router?.noteAck(1);
      this.emit();
      return;
    }
    this.packetHandler?.(recv, frame);
    this.emit();
  }

  /** 테스트·진단용: 수신 0x1B 를 직접 밀어 넣는다 */
  injectRecv(recv: ChannelDataRecv, frame: DecodedFrame | null): void {
    this.handleIncoming(recv, frame);
  }
}

export const meshService = new MeshCoreService();
