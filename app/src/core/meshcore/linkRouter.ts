/**
 * LTE ⇄ LoRa(MeshCore) 링크 상태기계 (설계서 4.1·4.2·4.5·4.7, PR #11).
 *
 *   · LTE 헬스체크: 5초 ping/pong. 2회 무응답(10초) = `LTE 불안정` 경고, 3회 무응답(15초)·WS 종료·offline = 단절.
 *   · 단절 시: MeshCore BLE 가 연결·대역 정상이면 `lora`, 아니면 `offline`.
 *   · 복귀 히스테리시스: pong 3회 이상 + 30초 연속 안정 → `lte`.
 *   · 핑퐁 방지: 5분 안에 LTE↔메시 전환이 3회 이상이면 60초 고정(전환 금지) + 복귀 조건 60초로 강화.
 *   · BRIDGE 승격: LoRa 로 보낸 패킷의 ACK(0x06, ack_status=1) 를 받으면 `lora` → `bridge`.
 *   · DuplicateFilter(codec.ts) 로 수신 패킷 (sender_id, seq) 중복 제거.
 *   · AckRetransmitter: ACK 재전송 5/15/30초 ×3회 (SOS 는 20초 ×10회).
 *   · PositionThrottle: 메시 모드 위치 보고 — 이동 15초 / 정지 60초.
 *
 * 이 파일은 React·브라우저 전역에 의존하지 않는다 (node --test 로 그대로 시험).
 */
import { DEDUP_CAPACITY, DEDUP_TTL_MS, DuplicateFilter } from './codec.ts';

export type LinkMode = 'lte' | 'lora' | 'bridge' | 'offline';

/** HUD 배지에 쓰는 짧은 이름 */
export const LINK_MODE_LABEL: Record<LinkMode, string> = { lte: 'LTE', lora: 'LoRa', bridge: 'BRG', offline: 'OFF' };
export const LINK_MODE_KO: Record<LinkMode, string> = {
  lte: 'LTE 정상', lora: 'LoRa 메시 전용', bridge: '브리지 경유', offline: '통신 두절',
};

// ── 임계값 (설계서 4.1·4.2) ───────────────────────────────────────────────────────────────────
export const PING_INTERVAL_MS = 5_000;
/** 연속 2회 무응답 = 10초 → LTE 불안정 경고 */
export const LTE_UNSTABLE_MISSES = 2;
/** 연속 3회 무응답 = 15초 → 단절 전환 */
export const LTE_MISS_LIMIT = 3;
/** LTE 복귀: pong 3회 이상 + 30초 연속 안정 */
export const LTE_RETURN_MIN_PONGS = 3;
export const LTE_RETURN_STABLE_MS = 30_000;
/** 핑퐁 방지: 5분 안에 3회 전환 → 60초 고정 */
export const FLAP_WINDOW_MS = 5 * 60_000;
export const FLAP_THRESHOLD = 3;
export const FLAP_HOLD_MS = 60_000;
/** 진동 구간에서는 복귀 조건을 60초로 강화하고 LTE 재시도 간격을 60초로 고정 */
export const FLAP_RETURN_STABLE_MS = 60_000;
export const FLAP_RETRY_INTERVAL_MS = 60_000;

const TRANSITION_KEY = 'atak_link_transitions_v1';

export interface RouterStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface RouterOptions {
  now?: () => number;
  /** 전환 시각 기록 보관 (sessionStorage 등). 없으면 메모리에만 둔다 */
  storage?: RouterStorage | null;
  dedup?: DuplicateFilter;
  pingIntervalMs?: number;
  missLimit?: number;
  returnStableMs?: number;
  returnMinPongs?: number;
  flapWindowMs?: number;
  flapThreshold?: number;
  flapHoldMs?: number;
  flapReturnStableMs?: number;
}

export interface LinkRouterState {
  mode: LinkMode;
  /** 단절 이후 LTE 복구를 시도하는 중인가 (WS 재접속·pong 대기) */
  lteProbing: boolean;
  meshConnected: boolean;
  meshBandOk: boolean | null;
  /** ping 2회 무응답 — 아직 전환 전 경고 */
  unstable: boolean;
  misses: number;
  lastPongAt: number;
  /** 복귀 안정 구간 시작 시각 (null = 아직 안정 구간 아님) */
  stableSince: number | null;
  stablePongs: number;
  /** 60초 고정 중 (5분 내 3회 전환) */
  flapHold: boolean;
  flapHoldUntil: number | null;
  /** 최근 5분 전환 횟수 */
  flapWindowCount: number;
  transitions: number[];
  /** 현재 복귀에 필요한 연속 안정 시간 */
  recoveryStableMs: number;
  /** LTE 재시도 간격 (진동 구간이면 60초) */
  retryIntervalMs: number;
  lastChangeAt: number;
  lastReason: string | null;
}

export type LinkRouterListener = (state: LinkRouterState, prevMode: LinkMode) => void;

export class LinkRouter {
  private readonly nowFn: () => number;
  private readonly storage: RouterStorage | null;
  private readonly dedup: DuplicateFilter;
  private readonly pingIntervalMs: number;
  private readonly missLimit: number;
  private readonly returnStableMs: number;
  private readonly returnMinPongs: number;
  private readonly flapWindowMs: number;
  private readonly flapThreshold: number;
  private readonly flapHoldMs: number;
  private readonly flapReturnStableMs: number;

  private mode: LinkMode = 'lte';
  private meshConnected = false;
  private meshBandOk: boolean | null = null;
  private misses = 0;
  private lastPongAt = 0;
  private stableSince: number | null = null;
  private stablePongs = 0;
  private flapHoldUntil: number | null = null;
  private lastChangeAt = 0;
  private lastReason: string | null = null;
  private lteProbing = false;
  private transitions: number[] = [];
  private readonly listeners = new Set<LinkRouterListener>();

  constructor(opts: RouterOptions = {}) {
    this.nowFn = opts.now ?? (() => Date.now());
    this.storage = opts.storage ?? null;
    this.dedup = opts.dedup ?? new DuplicateFilter({ capacity: DEDUP_CAPACITY, ttlMs: DEDUP_TTL_MS });
    this.pingIntervalMs = opts.pingIntervalMs ?? PING_INTERVAL_MS;
    this.missLimit = opts.missLimit ?? LTE_MISS_LIMIT;
    this.returnStableMs = opts.returnStableMs ?? LTE_RETURN_STABLE_MS;
    this.returnMinPongs = opts.returnMinPongs ?? LTE_RETURN_MIN_PONGS;
    this.flapWindowMs = opts.flapWindowMs ?? FLAP_WINDOW_MS;
    this.flapThreshold = opts.flapThreshold ?? FLAP_THRESHOLD;
    this.flapHoldMs = opts.flapHoldMs ?? FLAP_HOLD_MS;
    this.flapReturnStableMs = opts.flapReturnStableMs ?? FLAP_RETURN_STABLE_MS;
    this.transitions = this.loadTransitions();
    this.pruneTransitions(this.nowFn());
  }

  // ── 구독 ──────────────────────────────────────────────────────────────────────────────────
  subscribe(fn: LinkRouterListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  get currentMode(): LinkMode {
    return this.mode;
  }

  /** LTE 가 살아 있는 정상 경로인가 (메시 폴백이 필요 없는가) */
  get isLte(): boolean {
    return this.mode === 'lte';
  }

  // ── 상태 ──────────────────────────────────────────────────────────────────────────────────
  getState(): LinkRouterState {
    const now = this.nowFn();
    this.expireHold(now);
    this.pruneTransitions(now);
    const flapWindowCount = this.transitions.length;
    const flapActive = flapWindowCount >= this.flapThreshold;
    const flapHold = this.flapHoldUntil !== null && now < this.flapHoldUntil;
    return {
      mode: this.mode,
      lteProbing: this.lteProbing,
      meshConnected: this.meshConnected,
      meshBandOk: this.meshBandOk,
      unstable: this.mode === 'lte' && this.misses >= LTE_UNSTABLE_MISSES,
      misses: this.misses,
      lastPongAt: this.lastPongAt,
      stableSince: this.stableSince,
      stablePongs: this.stablePongs,
      flapHold,
      flapHoldUntil: this.flapHoldUntil,
      flapWindowCount,
      transitions: this.transitions.slice(),
      recoveryStableMs: flapActive ? this.flapReturnStableMs : this.returnStableMs,
      retryIntervalMs: flapActive ? FLAP_RETRY_INTERVAL_MS : this.pingIntervalMs,
      lastChangeAt: this.lastChangeAt,
      lastReason: this.lastReason,
    };
  }

  private notify(prevMode: LinkMode): void {
    const state = this.getState();
    for (const fn of this.listeners) fn(state, prevMode);
  }

  // ── 브라우저 이벤트로 들어오는 신호 ────────────────────────────────────────────────────────
  /** WS 메시지(특히 pong) 수신. 모드가 lte 면 정상 유지, 아니면 복귀 안정 구간을 쌓는다 */
  notePong(now: number = this.nowFn()): void {
    this.lastPongAt = now;
    this.misses = 0;
    if (this.mode === 'lte') {
      this.lteProbing = false;
      this.notify('lte');
      return;
    }
    // LTE 가 끊긴 상태에서 pong 이 오기 시작 → 연속 안정 구간 측정
    if (this.stableSince === null) this.stableSince = now;
    this.stablePongs += 1;
    const required = this.getState().recoveryStableMs;
    if (this.stablePongs >= this.returnMinPongs && now - this.stableSince >= required) {
      this.transition('lte', now, 'lte-stable');
      return;
    }
    this.notify(this.mode);
  }

  /** ping 주기마다 호출: 지난 ping 이후 pong(또는 아무 메시지)이 없었으면 1회 무응답 */
  noteLteMiss(now: number = this.nowFn()): void {
    if (this.mode === 'lte') {
      this.misses += 1;
      if (this.misses >= this.missLimit) {
        this.goDown(now, 'ping-timeout');
        return;
      }
      this.notify('lte');
      return;
    }
    // LTE 복귀를 기다리는 중에 한 번 놓치면 연속 안정이 끊긴다
    this.resetStable();
    this.notify(this.mode);
  }

  /** WS 종료·navigator.onLine=false 등 즉시 단절 */
  noteLteDown(now: number = this.nowFn(), reason = 'lte-down'): void {
    if (this.mode === 'lte') {
      this.misses = this.missLimit;
      this.goDown(now, reason);
      return;
    }
    this.resetStable();
    this.notify(this.mode);
  }

  /** WS 재접속(open) — 아직 lte 로 돌리지 않는다. pong 3회 + 30초 안정을 기다린다 */
  noteLteOpen(now: number = this.nowFn()): void {
    this.lteProbing = true;
    if (this.mode !== 'lte') this.resetStable(now);
    this.notify(this.mode);
  }

  /** MeshCore BLE 연결·대역 상태 변화 */
  setMeshState(mesh: { connected?: boolean; bandOk?: boolean | null }, now: number = this.nowFn()): void {
    if (mesh.connected !== undefined) this.meshConnected = mesh.connected;
    if (mesh.bandOk !== undefined) this.meshBandOk = mesh.bandOk;
    const usable = this.meshUsable();
    if (this.mode === 'lte') {
      this.notify('lte');
      return;
    }
    if (usable && this.mode === 'offline') {
      this.transition('lora', now, 'mesh-up');
      return;
    }
    if (!usable && (this.mode === 'lora' || this.mode === 'bridge')) {
      this.transition('offline', now, 'mesh-down');
      return;
    }
    this.notify(this.mode);
  }

  /** 0x06 ACK 수신: ack_status=1(팀 전달) → BRIDGE 승격 */
  noteAck(ackStatus: number, now: number = this.nowFn()): void {
    if (ackStatus === 1 && this.mode === 'lora') {
      this.transition('bridge', now, 'bridge-ack');
      return;
    }
    this.notify(this.mode);
  }

  /** (sender_id, seq) 중복 제거 — true 면 이미 본 패킷 */
  isDuplicatePacket(senderId: number, seq: number, now: number = this.nowFn()): boolean {
    return this.dedup.isDuplicate(senderId, seq, now);
  }

  private meshUsable(): boolean {
    return this.meshConnected && this.meshBandOk !== false;
  }

  private goDown(now: number, reason: string): void {
    const next: LinkMode = this.meshUsable() ? 'lora' : 'offline';
    this.resetStable();
    this.lteProbing = true;
    if (next === this.mode) {
      // 이미 같은 비-LTE 모드 — 모드 전환은 아니지만 상태(무응답)는 알린다
      this.notify(this.mode);
      return;
    }
    this.transition(next, now, reason);
  }

  private resetStable(now?: number): void {
    this.stableSince = null;
    this.stablePongs = 0;
    void now;
  }

  private transition(next: LinkMode, now: number, reason: string): void {
    if (next === this.mode) return;
    this.expireHold(now);
    if (this.flapHoldUntil !== null && now < this.flapHoldUntil) {
      // 60초 고정 중 — 전환하지 않는다 (복귀 안정 구간은 계속 쌓인다)
      this.notify(this.mode);
      return;
    }
    const prev = this.mode;
    const crossesLte = (prev === 'lte') !== (next === 'lte');
    // 핑퐁 방지는 LTE↔메시 경계를 넘는 전환만 센다 (lora↔bridge 승격은 링크 전환이 아니다)
    if (crossesLte) {
      this.pruneTransitions(now);
      this.transitions.push(now);
      if (this.transitions.length >= this.flapThreshold) {
        this.flapHoldUntil = now + this.flapHoldMs;
      }
      this.saveTransitions();
    }
    this.mode = next;
    this.lastChangeAt = now;
    this.lastReason = reason;
    if (next === 'lte') {
      this.lteProbing = false;
      this.misses = 0;
      this.resetStable();
    } else {
      this.resetStable();
    }
    this.notify(prev);
  }

  private expireHold(now: number): void {
    if (this.flapHoldUntil !== null && now >= this.flapHoldUntil) this.flapHoldUntil = null;
  }

  private pruneTransitions(now: number): void {
    const cutoff = now - this.flapWindowMs;
    while (this.transitions.length && this.transitions[0] <= cutoff) this.transitions.shift();
  }

  private loadTransitions(): number[] {
    if (!this.storage) return [];
    try {
      const raw = this.storage.getItem(TRANSITION_KEY);
      if (!raw) return [];
      const arr = JSON.parse(raw) as unknown;
      if (!Array.isArray(arr)) return [];
      return arr.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
    } catch {
      return [];
    }
  }

  private saveTransitions(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(TRANSITION_KEY, JSON.stringify(this.transitions));
    } catch {
      // 저장 실패(사생활 모드 등) 시 메모리 기록만 유지
    }
  }
}

// ═════════════════════════════════════════════════════════════════════════════════════════════
// ACK 재전송 (설계서 4.5)
// ═════════════════════════════════════════════════════════════════════════════════════════════
/** 일반: 5초 → 15초 → 30초 (각 재전송까지의 간격, 최대 3회) */
export const ACK_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000];
export const ACK_MAX_RETRIES = 3;
/** SOS: ACK 또는 해제까지 20초 간격 최대 10회 */
export const SOS_RETRY_INTERVAL_MS = 20_000;
export const SOS_MAX_RETRIES = 10;

export interface TimerApi {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemTimers: TimerApi = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
};

export interface AckRetransmitterOptions {
  /** 같은 seq 로 RETX 플래그를 세워 다시 보낸다 (attempt 1..N) */
  resend: (key: string, attempt: number) => void | Promise<void>;
  /** 최대 횟수까지 ACK 가 없을 때 — outbox 에 meshFailed 표시 */
  onGiveUp?: (key: string) => void;
  timers?: TimerApi;
}

interface RetransmitRecord {
  key: string;
  sos: boolean;
  /** 지금까지 보낸 재전송 횟수 */
  attempts: number;
  timer: unknown;
}

/**
 * ACK 대기 패킷의 재전송 스케줄.
 *   일반: 5,000 → 20,000 → 50,000 ms 에 재전송(1·2·3회), 80,000 ms 에 포기.
 *   SOS : 20,000 ms 간격 10회(20,000 … 200,000), 220,000 ms 에 포기.
 */
export class AckRetransmitter {
  private readonly resendFn: (key: string, attempt: number) => void | Promise<void>;
  private readonly giveUpFn: ((key: string) => void) | null;
  private readonly timers: TimerApi;
  private readonly records = new Map<string, RetransmitRecord>();

  constructor(opts: AckRetransmitterOptions) {
    this.resendFn = opts.resend;
    this.giveUpFn = opts.onGiveUp ?? null;
    this.timers = opts.timers ?? systemTimers;
  }

  /** ACK 가 필요한 패킷 추적 시작 (이미 추적 중이면 무시) */
  track(key: string, opts: { sos?: boolean } = {}): void {
    if (this.records.has(key)) return;
    const rec: RetransmitRecord = { key, sos: opts.sos === true, attempts: 0, timer: null };
    this.records.set(key, rec);
    this.schedule(rec);
  }

  /** ACK 수신 → 추적 중이면 true */
  acknowledge(key: string): boolean {
    const rec = this.records.get(key);
    if (!rec) return false;
    this.cancelRecord(rec);
    return true;
  }

  /** SOS 해제 등으로 취소 */
  cancel(key: string): void {
    const rec = this.records.get(key);
    if (rec) this.cancelRecord(rec);
  }

  isPending(key: string): boolean {
    return this.records.has(key);
  }

  pendingCount(): number {
    return this.records.size;
  }

  pendingKeys(): string[] {
    return Array.from(this.records.keys());
  }

  dispose(): void {
    for (const rec of this.records.values()) {
      if (rec.timer !== null) this.timers.clearTimeout(rec.timer);
    }
    this.records.clear();
  }

  private maxRetries(rec: RetransmitRecord): number {
    return rec.sos ? SOS_MAX_RETRIES : ACK_MAX_RETRIES;
  }

  private nextDelay(rec: RetransmitRecord): number {
    if (rec.sos) return SOS_RETRY_INTERVAL_MS;
    return ACK_RETRY_DELAYS_MS[Math.min(rec.attempts, ACK_RETRY_DELAYS_MS.length - 1)];
  }

  private schedule(rec: RetransmitRecord): void {
    const delay = this.nextDelay(rec);
    rec.timer = this.timers.setTimeout(() => {
      rec.timer = null;
      if (!this.records.has(rec.key)) return;
      if (rec.attempts < this.maxRetries(rec)) {
        rec.attempts += 1;
        try {
          const r = this.resendFn(rec.key, rec.attempts);
          if (r && typeof (r as Promise<void>).catch === 'function') (r as Promise<void>).catch(() => {});
        } catch {
          // 재전송 실패는 다음 간격에 다시 시도한다
        }
        this.schedule(rec);
        return;
      }
      // 최대 재전송 뒤 유예 시간까지 ACK 없음 → 포기
      this.records.delete(rec.key);
      this.giveUpFn?.(rec.key);
    }, delay);
  }

  private cancelRecord(rec: RetransmitRecord): void {
    if (rec.timer !== null) this.timers.clearTimeout(rec.timer);
    rec.timer = null;
    this.records.delete(rec.key);
  }
}

/** ACK 키: `<sender_id>:<seq>` (0x06 ack_sender/ack_seq 와 같은 값) */
export function ackKey(senderId: number, seq: number): string {
  return `${senderId & 0xffff}:${seq & 0xffff}`;
}

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 메시 모드 위치 보고 스로틀 (설계서 4.7)
// ═════════════════════════════════════════════════════════════════════════════════════════════
export const MESH_POS_MOVE_INTERVAL_MS = 15_000;
export const MESH_POS_STILL_INTERVAL_MS = 60_000;
/** 이동 판정 속도 (m/s) */
export const MESH_POS_MOVE_SPEED_MPS = 0.5;
/** 최근 60초 이동 거리 ≥ 15 m 면 이동 중 (정지 판정과 같은 기준) */
export const MESH_POS_MOVE_MIN_M = 15;
export const MESH_POS_STILL_WINDOW_MS = 60_000;

const EARTH_R_M = 6_371_008.8;
const rad = (d: number) => (d * Math.PI) / 180;

/** 두 좌표 사이 거리 (m, haversine) */
export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

export class PositionThrottle {
  private samples: { lat: number; lon: number; t: number }[] = [];
  private lastSentAt: number | null = null;
  private lastSentPoint: { lat: number; lon: number } | null = null;

  private prune(now: number): void {
    const cutoff = now - MESH_POS_STILL_WINDOW_MS;
    while (this.samples.length && this.samples[0].t < cutoff) this.samples.shift();
  }

  private observe(now: number, lat: number, lon: number): void {
    const last = this.samples[this.samples.length - 1];
    if (last && last.t === now && last.lat === lat && last.lon === lon) return;
    this.samples.push({ lat, lon, t: now });
    this.prune(now);
  }

  /** 최근 60초 이동 거리 (m) — 첫 표본부터 현재 위치까지 */
  private movedWithinWindow(lat: number, lon: number): number {
    const ref = this.samples[0];
    if (!ref) return 0;
    return haversineM(ref.lat, ref.lon, lat, lon);
  }

  isMoving(now: number, lat: number, lon: number, speedMps: number | null = null): boolean {
    this.observe(now, lat, lon);
    if (speedMps != null && Number.isFinite(speedMps) && speedMps > MESH_POS_MOVE_SPEED_MPS) return true;
    return this.movedWithinWindow(lat, lon) >= MESH_POS_MOVE_MIN_M;
  }

  /** 지금 위치를 보내야 하는가 (이동 15초 / 정지 60초) */
  shouldSend(now: number, lat: number, lon: number, speedMps: number | null = null): boolean {
    if (this.lastSentAt === null) return true;
    const interval = this.intervalMs(now, lat, lon, speedMps);
    if (now - this.lastSentAt < interval) return false;
    return true;
  }

  intervalMs(now: number, lat: number, lon: number, speedMps: number | null = null): number {
    return this.isMoving(now, lat, lon, speedMps) ? MESH_POS_MOVE_INTERVAL_MS : MESH_POS_STILL_INTERVAL_MS;
  }

  markSent(now: number, lat: number, lon: number): void {
    this.observe(now, lat, lon);
    this.lastSentAt = now;
    this.lastSentPoint = { lat, lon };
  }

  reset(): void {
    this.samples = [];
    this.lastSentAt = null;
    this.lastSentPoint = null;
  }

  get lastSent(): number {
    return this.lastSentAt ?? 0;
  }

  get lastPoint(): { lat: number; lon: number } | null {
    return this.lastSentPoint;
  }
}
