import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACK_MAX_RETRIES, ACK_RETRY_DELAYS_MS, AckRetransmitter, FLAP_HOLD_MS, FLAP_RETURN_STABLE_MS, FLAP_RETRY_INTERVAL_MS,
  LTE_MISS_LIMIT, LTE_RETURN_MIN_PONGS, LTE_RETURN_STABLE_MS, LinkRouter, MESH_POS_MOVE_INTERVAL_MS, MESH_POS_STILL_INTERVAL_MS,
  PING_INTERVAL_MS, PositionThrottle, SOS_MAX_RETRIES, SOS_RETRY_INTERVAL_MS, ackKey, haversineM,
  type LinkRouterState, type RouterStorage, type TimerApi,
} from '../src/core/meshcore/linkRouter.ts';
import {
  MESH_BLOCK_KO, buildMeshPacket, buildPositionPacket, encodeMeshEntry, flushOutboxEntry, markMeshFailed, meshEntryResolved,
  type MeshOutboxEntry, type OutboxFallbackBridge, type OutboxFlushDeps, type OutboxHttpResult,
} from '../src/core/meshcore/meshcoreTransport.ts';
import { decodePacket, encodePacket, FLAGS, type DecodedFrame } from '../src/core/meshcore/codec.ts';

// ── 도우미 ──────────────────────────────────────────────────────────────────────────────────
class MemStorage implements RouterStorage {
  m = new Map<string, string>();
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, v); }
}

class FakeTimers implements TimerApi {
  now = 0;
  private nextId = 1;
  private timers: { id: number; at: number; fn: () => void }[] = [];
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.push({ id, at: this.now + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter(t => t.id !== handle);
  }
  /** ms 만큼 진행하며 예정된 타이머를 시각 순으로 실행 */
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      this.now = next.at;
      next.fn();
    }
    this.now = target;
  }
}

const T0 = 1_800_000_000_000;
function makeRouter(opts: { storage?: RouterStorage; start?: number } = {}) {
  const clock = { t: opts.start ?? T0 };
  const router = new LinkRouter({ now: () => clock.t, storage: opts.storage ?? null });
  return { router, clock };
}

/** 메시 상태(lora)로 만든 라우터 — t 동안 ping 3회 무응답 */
function makeLoraRouter(start = T0, storage?: RouterStorage) {
  const { router, clock } = makeRouter({ start, storage });
  router.setMeshState({ connected: true, bandOk: true });
  // WS 열림 → pong 정상 → 5초 간격 3회 무응답
  router.noteLteOpen();
  router.notePong();
  clock.t += PING_INTERVAL_MS; router.noteLteMiss();
  clock.t += PING_INTERVAL_MS; router.noteLteMiss();
  clock.t += PING_INTERVAL_MS; router.noteLteMiss();
  return { router, clock };
}

const POS_ENTRY: MeshOutboxEntry = {
  key: 'obj:sos-1', method: 'PUT', path: '/api/objects/sos-1',
  body: { kind: 'sos', scope: 'all', data: { geom: { type: 'Point', coordinates: [126.9882, 37.4264] }, note: 'GPS ±5m' } },
  label: '비상 경보', at: T0, tries: 0,
};

const CONTACT_ENTRY: MeshOutboxEntry = {
  key: 'obj:c-1', method: 'PUT', path: '/api/objects/c-1',
  body: {
    kind: 'contact', scope: 'all',
    data: {
      geom: { type: 'Point', coordinates: [126.9, 37.4] }, label: '표적 A', symbol: 'inf', affiliation: 'enemy',
      heading: 270, speed: 12, confidence: 80,
    },
  },
  label: '접촉 보고 · 표적 A', at: T0 + 1, tries: 0,
};

const MARKER_ENTRY: MeshOutboxEntry = {
  key: 'obj:m-1', method: 'PUT', path: '/api/objects/m-1',
  body: { kind: 'marker', scope: 'all', data: { geom: { type: 'Point', coordinates: [127.0, 37.5] }, icon: 'lz', label: 'HLZ 1', color: '#2fd36b' } },
  label: '마커 · HLZ 1', at: T0 + 2, tries: 0,
};

const MEDEVAC_ENTRY: MeshOutboxEntry = {
  key: 'obj:r-1', method: 'PUT', path: '/api/objects/r-1',
  body: {
    kind: 'request', scope: 'all',
    data: {
      geom: { type: 'Point', coordinates: [126.95, 37.45] }, type: 'medevac', label: '의무후송 9-LINE · 긴급',
      medevac: {
        urgency: { A: 0, B: 2, C: 1, D: 0, E: 0 }, equipment: 'B', litter: 2, ambulatory: 1,
        security: 'P', marking: 'D', nationality: '아군 군인', remarks: 'NBC 없음', radio: 'VIPER 1', pickup: { lat: 37.45, lon: 126.95 },
      },
    },
  },
  label: '요청 · 의무후송', at: T0 + 3, tries: 0,
};

const TEXT_ENTRY: MeshOutboxEntry = {
  key: 'obj:t-1', method: 'PUT', path: '/api/objects/t-1',
  body: { kind: 'msg', scope: 'all', data: { channel: 'all', text: '전진 개시', geom: { type: 'Point', coordinates: [126.98, 37.42] } } },
  label: '교신 · 전체망', at: T0 + 4, tries: 0,
};

const FILE_ENTRY: MeshOutboxEntry = {
  key: 'obj:f-1', method: 'PUT', path: '/api/objects/f-1',
  body: { kind: 'msg', scope: 'all', data: { channel: 'all', text: '사진', geom: { type: 'Point', coordinates: [126.98, 37.42] }, file: { id: '', url: 'blob:x', mime: 'image/jpeg' } } },
  file: { name: 'x.jpg' }, label: '사진 교신', at: T0 + 5, tries: 0,
};

const DELETE_ENTRY: MeshOutboxEntry = {
  key: 'obj:d-1', method: 'DELETE', path: '/api/objects/d-1', label: '표적 삭제', at: T0 + 6, tries: 0,
};

const LINE_ENTRY: MeshOutboxEntry = {
  key: 'obj:l-1', method: 'PUT', path: '/api/objects/l-1',
  body: { kind: 'line', scope: 'all', data: { geom: { type: 'LineString', coordinates: [[126.9, 37.4], [127.0, 37.5]] }, label: '통제선' } },
  label: '선 · 통제선', at: T0 + 7, tries: 0,
};

const AREA_ENTRY: MeshOutboxEntry = {
  key: 'obj:a-1', method: 'PUT', path: '/api/objects/a-1',
  body: { kind: 'area', scope: 'all', data: { geom: { type: 'Polygon', coordinates: [[[126.9, 37.4], [127.0, 37.4], [127.0, 37.5], [126.9, 37.4]]] }, label: '작전구역' } },
  label: '구역 · 작전구역', at: T0 + 8, tries: 0,
};

const TASK_ENTRY: MeshOutboxEntry = {
  key: 'obj:k-1', method: 'PUT', path: '/api/objects/k-1',
  body: { kind: 'task', scope: 'all', data: { label: '정찰 임무', status: 'draft' } },
  label: '임무 · 정찰', at: T0 + 9, tries: 0,
};

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 1. linkRouter — 상태 전이 (15초 단절, 30초 복귀 히스테리시스, 5분 3회 → 60초 고정)
// ═════════════════════════════════════════════════════════════════════════════════════════════
test('linkRouter: 기본값은 LTE — pong 이 오면 lte 유지', () => {
  const { router, clock } = makeRouter();
  assert.equal(router.currentMode, 'lte');
  router.noteLteOpen();
  router.notePong();
  assert.equal(router.currentMode, 'lte');
  assert.equal(router.getState().unstable, false);
  clock.t += 5_000;
  assert.equal(router.getState().recoveryStableMs, LTE_RETURN_STABLE_MS);
  assert.equal(router.getState().retryIntervalMs, PING_INTERVAL_MS);
});

test('linkRouter: ping 2회 무응답(10초)은 불안정 경고만, 3회 무응답(15초)에 lora 전환', () => {
  const { router, clock } = makeRouter();
  router.setMeshState({ connected: true, bandOk: true });
  router.noteLteOpen();
  router.notePong();
  router.noteLteMiss();
  assert.equal(router.currentMode, 'lte');
  assert.equal(router.getState().unstable, false); // 1회
  clock.t += 5_000;
  router.noteLteMiss();
  assert.equal(router.currentMode, 'lte');
  assert.equal(router.getState().unstable, true); // 2회 = 10초 경고
  assert.equal(router.getState().misses, 2);
  clock.t += 5_000;
  router.noteLteMiss(); // 3회 = 15초
  assert.equal(router.currentMode, 'lora');
  assert.equal(router.getState().misses, LTE_MISS_LIMIT);
  assert.equal(router.getState().lteProbing, true);
});

test('linkRouter: MeshCore 미연결·대역 오류면 단절 시 offline (lora 로 못 감)', () => {
  const a = makeRouter();
  a.router.notePong();
  a.clock.t += 15_000;
  a.router.noteLteDown(a.clock.t, 'ws-close:1006');
  assert.equal(a.router.currentMode, 'offline');

  const b = makeRouter();
  b.router.setMeshState({ connected: true, bandOk: false }); // KR920 밖 → 송신 차단
  b.router.noteLteDown();
  assert.equal(b.router.currentMode, 'offline');

  // 비-LTE 상태에서 MeshCore 가 붙으면 lora 로 올라간다
  b.clock.t += 5_000;
  b.router.setMeshState({ connected: true, bandOk: true });
  assert.equal(b.router.currentMode, 'lora');
  // BLE 끊김 → offline
  b.clock.t += 5_000;
  b.router.setMeshState({ connected: false });
  assert.equal(b.router.currentMode, 'offline');
});

test('linkRouter: WS onclose·offline 즉시 단절 (4401 제외는 useLink 가 처리)', () => {
  const { router, clock } = makeRouter();
  router.setMeshState({ connected: true, bandOk: true });
  router.notePong();
  router.noteLteDown(clock.t, 'ws-close:1006');
  assert.equal(router.currentMode, 'lora');
});

test('linkRouter: 복귀 히스테리시스 — pong 3회 이상 + 30초 연속 안정이어야 lte', () => {
  const { router, clock } = makeLoraRouter();
  assert.equal(router.currentMode, 'lora');
  const downAt = clock.t;

  // WS 재접속(open) 뒤 첫 pong = 안정 구간 시작
  clock.t = downAt + 1_000;
  router.noteLteOpen();
  router.notePong(); // pongs 1, stableSince = downAt+1s
  assert.equal(router.getState().stableSince, downAt + 1_000);

  // pong 2·3 (5초 간격) — 3회를 채워도 10초뿐이라 아직 lora
  clock.t += 5_000; router.notePong();
  clock.t += 5_000; router.notePong();
  assert.equal(router.getState().stablePongs, LTE_RETURN_MIN_PONGS);
  assert.equal(router.currentMode, 'lora');

  // 30초가 되기 전(29초)까지는 lora 유지
  clock.t = downAt + 1_000 + 29_000;
  router.notePong();
  assert.equal(clock.t - (downAt + 1_000), 29_000);
  assert.equal(clock.t - (downAt + 1_000) < LTE_RETURN_STABLE_MS, true);
  assert.equal(router.currentMode, 'lora');

  // 30초 경과 + pong 3회 이상 → lte
  clock.t = downAt + 1_000 + 30_000;
  router.notePong();
  assert.equal(router.currentMode, 'lte');
  assert.equal(router.getState().stableSince, null);
});

test('linkRouter: 복귀 대기 중 무응답이 한 번 오면 연속 안정 구간이 끊긴다', () => {
  const { router, clock } = makeLoraRouter();
  robotOpenAndPong(router, clock); // t+5 pong
  clock.t += 5_000; router.notePong(); // t+10 pong (pongs 2)
  clock.t += 5_000; router.noteLteMiss(); // t+15 miss → 리셋
  assert.equal(router.getState().stableSince, null);
  assert.equal(router.getState().stablePongs, 0);
  // 다시 30초를 쌓아야 한다
  clock.t += 5_000; router.notePong(); clock.t += 5_000; router.notePong(); clock.t += 5_000; router.notePong();
  assert.equal(router.currentMode, 'lora');
});

function robotOpenAndPong(router: LinkRouter, clock: { t: number }) {
  clock.t += 1_000;
  router.noteLteOpen();
  clock.t += 5_000;
  router.notePong();
}

test('linkRouter: 5분 안 3회 전환 → 60초 고정, 복귀 조건 60초로 강화, 재시도 간격 60초', () => {
  const { router, clock } = makeRouter();
  router.setMeshState({ connected: true, bandOk: true });
  router.notePong();

  // 1회: lte → lora
  router.noteLteDown(clock.t, 'down-1');
  assert.equal(router.currentMode, 'lora');
  // 2회: 30초 안정 복귀 → lte
  clock.t += 1_000; router.noteLteOpen();
  clock.t += 5_000; router.notePong();
  clock.t += 5_000; router.notePong();
  clock.t += 5_000; router.notePong();
  clock.t += 20_000; router.notePong(); // 첫 pong +35초? → stableSince 기준 35초 경과
  assert.equal(router.currentMode, 'lte');
  assert.equal(router.getState().flapWindowCount, 2);

  // 3회: lte → lora → 즉시 60초 고정
  clock.t += 5_000;
  const thirdAt = clock.t;
  router.noteLteDown(thirdAt, 'down-3');
  assert.equal(router.currentMode, 'lora');
  let st = router.getState();
  assert.equal(st.flapWindowCount, 3);
  assert.equal(st.flapHold, true);
  assert.equal(st.flapHoldUntil, thirdAt + FLAP_HOLD_MS);
  assert.equal(st.retryIntervalMs, FLAP_RETRY_INTERVAL_MS);
  assert.equal(st.recoveryStableMs, FLAP_RETURN_STABLE_MS);

  // 고정 중에는 pong 이 계속 와도 전환하지 않는다
  clock.t += 1_000; router.noteLteOpen();
  router.notePong();
  for (let i = 0; i < 11; i++) { clock.t += 5_000; router.notePong(); } // thirdAt+56s < +60s
  assert.equal(clock.t < thirdAt + FLAP_HOLD_MS, true);
  assert.equal(router.currentMode, 'lora', '60초 고정 중에는 전환 금지');

  // 고정 해제(60초 경과) 직후에도 복귀 조건 60초 안정이 남아 있다
  clock.t = thirdAt + 59_000;
  router.notePong();
  assert.equal(router.currentMode, 'lora');
  clock.t = thirdAt + 60_000; // 고정 해제 시각, 안정 구간은 59초 뿐
  router.notePong();
  assert.equal(router.getState().flapHold, false);
  assert.equal(router.currentMode, 'lora');
  clock.t = thirdAt + 61_000; // 첫 복귀 pong(thirdAt+1000)부터 60초 경과
  router.notePong();
  assert.equal(router.currentMode, 'lte');
});

test('linkRouter: 5분 창을 벗어난 전환은 진동 횟수에서 빠진다', () => {
  const { router, clock } = makeRouter();
  router.setMeshState({ connected: true, bandOk: true });
  router.notePong();
  router.noteLteDown();
  assert.equal(router.getState().flapWindowCount, 1);
  clock.t += 5 * 60_000 + 1;
  assert.equal(router.getState().flapWindowCount, 0, '5분 창 밖 전환은 진동 횟수에서 빠진다');
  assert.equal(router.getState().retryIntervalMs, PING_INTERVAL_MS);
  assert.equal(router.getState().recoveryStableMs, LTE_RETURN_STABLE_MS);
});

test('linkRouter: 전환 기록은 storage 에 남아 앱 재시작 후에도 5분 창이 이어진다', () => {
  const storage = new MemStorage();
  const a = makeRouter({ storage });
  a.router.setMeshState({ connected: true, bandOk: true });
  a.router.notePong();
  a.router.noteLteDown(a.clock.t); // 전환 1 저장
  assert.equal(a.router.getState().flapWindowCount, 1);

  // 재시작(같은 storage, 10초 뒤): 직전 전환이 5분 창에 남아 있다
  const b = makeRouter({ storage, start: T0 + 10_000 });
  assert.equal(b.router.getState().flapWindowCount, 1);
  b.router.setMeshState({ connected: true, bandOk: true });
  b.router.noteLteDown(b.clock.t); // 전환 2 (lte→lora)
  assert.equal(b.router.currentMode, 'lora');
  assert.equal(b.router.getState().flapWindowCount, 2);
  assert.equal(b.router.getState().flapHold, false);

  // 30초 안정 뒤 복귀 = 전환 3 → 60초 고정 무장
  b.clock.t += 1_000; b.router.noteLteOpen(); b.router.notePong();
  for (let i = 0; i < 6; i++) { b.clock.t += 5_000; b.router.notePong(); }
  assert.equal(b.router.currentMode, 'lte');
  assert.equal(b.router.getState().flapWindowCount, 3);
  assert.equal(b.router.getState().flapHold, true);
});

test('linkRouter: BRIDGE 승격 (ack_status=1) · 거부(2)는 승격 없음 · lora↔bridge 는 진동 횟수에 안 든다', () => {
  const { router, clock } = makeLoraRouter();
  assert.equal(router.currentMode, 'lora');
  router.noteAck(2);
  assert.equal(router.currentMode, 'lora');
  router.noteAck(0);
  assert.equal(router.currentMode, 'lora');
  router.noteAck(1);
  assert.equal(router.currentMode, 'bridge');
  assert.equal(router.getState().flapWindowCount, 1); // lte→lora 만
  // BRIDGE 중 BLE 끊김 → offline
  router.setMeshState({ connected: false });
  assert.equal(router.currentMode, 'offline');
  router.setMeshState({ connected: true, bandOk: true });
  assert.equal(router.currentMode, 'lora'); // 다시 붙으면 lora (다시 ACK 받아야 bridge)
  assert.equal(router.getState().flapWindowCount, 1);
});

test('linkRouter: DuplicateFilter 연동 — 같은 (sender_id, seq) 는 두 번만에 중복, TTL 5분 뒤 새 패킷', () => {
  const { router, clock } = makeRouter();
  assert.equal(router.isDuplicatePacket(10, 7, clock.t), false);
  assert.equal(router.isDuplicatePacket(10, 7, clock.t + 1_000), true);
  assert.equal(router.isDuplicatePacket(10, 8, clock.t + 1_000), false);
  assert.equal(router.isDuplicatePacket(11, 7, clock.t + 1_000), false);
  assert.equal(router.isDuplicatePacket(10, 7, clock.t + 5 * 60_000 + 1), false);
});

test('linkRouter: 리스너 구독 — 모드가 바뀔 때 (state, prevMode) 로 통지', () => {
  const { router, clock } = makeRouter();
  const seen: { mode: string; prev: string }[] = [];
  const unsub = router.subscribe((st: LinkRouterState, prev: string) => {
    if (st.mode !== prev) seen.push({ mode: st.mode, prev });
  });
  router.setMeshState({ connected: true, bandOk: true });
  router.noteLteDown(clock.t);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { mode: 'lora', prev: 'lte' });
  unsub();
  router.setMeshState({ connected: false });
  assert.equal(seen.length, 1);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 2. ACK 재전송 스케줄 (일반 5/15/30초 3회, SOS 20초×10회)
// ═════════════════════════════════════════════════════════════════════════════════════════════
test('AckRetransmitter: 일반 패킷은 5초→15초→30초 간격으로 3회 재전송, 80초에 포기', () => {
  const timers = new FakeTimers();
  const events: string[] = [];
  const rt = new AckRetransmitter({
    resend: (key, attempt) => { events.push(`${timers.now}:resend:${key}:${attempt}`); },
    onGiveUp: (key) => { events.push(`${timers.now}:giveup:${key}`); },
    timers,
  });
  rt.track('10:1');
  assert.equal(rt.isPending('10:1'), true);
  assert.equal(rt.pendingCount(), 1);
  assert.deepEqual(ACK_RETRY_DELAYS_MS, [5_000, 15_000, 30_000]);
  assert.equal(ACK_MAX_RETRIES, 3);

  timers.advance(4_999);
  assert.deepEqual(events, []);
  timers.advance(1);
  assert.deepEqual(events, ['5000:resend:10:1:1']);
  timers.advance(14_999);
  assert.deepEqual(events, ['5000:resend:10:1:1']);
  timers.advance(1); // 20,000
  assert.deepEqual(events, ['5000:resend:10:1:1', '20000:resend:10:1:2']);
  timers.advance(30_000); // 50,000
  assert.deepEqual(events, ['5000:resend:10:1:1', '20000:resend:10:1:2', '50000:resend:10:1:3']);
  timers.advance(29_999);
  assert.equal(events.length, 3);
  timers.advance(1); // 80,000 → 포기
  assert.deepEqual(events, ['5000:resend:10:1:1', '20000:resend:10:1:2', '50000:resend:10:1:3', '80000:giveup:10:1']);
  assert.equal(rt.isPending('10:1'), false);
  timers.advance(1_000_000);
  assert.equal(events.length, 4, '포기 뒤에는 더 이상 재전송하지 않는다');
});

test('AckRetransmitter: SOS 는 20초 간격 최대 10회, 220초에 포기', () => {
  const timers = new FakeTimers();
  const resends: number[] = [];
  let gaveUpAt = -1;
  const rt = new AckRetransmitter({
    resend: (_key, attempt) => { resends.push(attempt); assert.equal(timers.now, attempt * SOS_RETRY_INTERVAL_MS); },
    onGiveUp: () => { gaveUpAt = timers.now; },
    timers,
  });
  assert.equal(SOS_RETRY_INTERVAL_MS, 20_000);
  assert.equal(SOS_MAX_RETRIES, 10);
  rt.track('10:2', { sos: true });
  timers.advance(200_000);
  assert.deepEqual(resends, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(gaveUpAt, -1);
  timers.advance(19_999);
  assert.equal(gaveUpAt, -1);
  timers.advance(1);
  assert.equal(gaveUpAt, 220_000);
  assert.equal(rt.pendingCount(), 0);
});

test('AckRetransmitter: ACK 수신·취소하면 남은 재전송을 멈춘다', () => {
  const timers = new FakeTimers();
  const events: string[] = [];
  const rt = new AckRetransmitter({
    resend: (key, attempt) => { events.push(`${timers.now}:${key}:${attempt}`); },
    onGiveUp: (key) => { events.push(`${timers.now}:giveup:${key}`); },
    timers,
  });
  rt.track('10:3');
  timers.advance(5_000);
  assert.deepEqual(events, ['5000:10:3:1']);
  assert.equal(rt.acknowledge('10:3'), true);
  assert.equal(rt.acknowledge('10:3'), false); // 이미 끝남
  timers.advance(500_000);
  assert.deepEqual(events, ['5000:10:3:1']);

  rt.track('10:4', { sos: true });
  timers.advance(20_000);
  rt.cancel('10:4');
  const before = events.length;
  timers.advance(500_000);
  assert.equal(events.length, before);

  // 추적 중이 아닌 키는 false
  assert.equal(rt.acknowledge('99:99'), false);
  assert.equal(ackKey(0xffff, 65535), '65535:65535');
  assert.equal(ackKey(10, 7), '10:7');
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 3. 메시 모드 위치 보고 스로틀 (이동 15초 / 정지 60초)
// ═════════════════════════════════════════════════════════════════════════════════════════════
test('PositionThrottle: 정지 중에는 60초마다, 이동(속도 > 0.5 m/s) 중에는 15초마다', () => {
  const thr = new PositionThrottle();
  assert.equal(thr.shouldSend(0, 37.4, 126.9), true);
  thr.markSent(0, 37.4, 126.9);
  assert.equal(thr.shouldSend(30_000, 37.4, 126.9, 0), false);
  assert.equal(thr.shouldSend(59_999, 37.4, 126.9, 0), false);
  assert.equal(thr.shouldSend(60_000, 37.4, 126.9, 0), true);
  thr.reset();
  thr.markSent(0, 37.4, 126.9);
  assert.equal(thr.shouldSend(14_999, 37.4, 126.9, 1.5), false);
  assert.equal(thr.intervalMs(14_999, 37.4, 126.9, 1.5), MESH_POS_MOVE_INTERVAL_MS);
  assert.equal(thr.shouldSend(15_000, 37.4, 126.9, 1.5), true);
  assert.equal(thr.intervalMs(15_000, 37.4, 126.9, 0), MESH_POS_STILL_INTERVAL_MS);
});

test('PositionThrottle: 속도가 낮아도 최근 60초 15m 이상 움직이면 이동 중으로 본다', () => {
  const thr = new PositionThrottle();
  thr.markSent(0, 37.4, 126.9);
  // 위도 0.0002도 ≈ 22 m
  assert.equal(haversineM(37.4, 126.9, 37.4002, 126.9) >= 15, true);
  assert.equal(thr.isMoving(10_000, 37.4002, 126.9, 0), true);
  assert.equal(thr.shouldSend(15_000, 37.4002, 126.9, 0), true);
  // 5 m 만 움직임 → 정지 (60초)
  const still = new PositionThrottle();
  still.markSent(0, 37.4, 126.9);
  assert.equal(still.isMoving(10_000, 37.40004, 126.9, 0), false);
  assert.equal(still.shouldSend(30_000, 37.40004, 126.9, 0), false);
  assert.equal(still.shouldSend(60_000, 37.40004, 126.9, 0), true);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// 4. outbox 폴백 — 허용 타입 vs 제외 타입, meshSent 표시 후 LTE 복귀 시 멱등 재PUT
// ═════════════════════════════════════════════════════════════════════════════════════════════
test('buildMeshPacket: 허용 타입 5종이 각각 0x02/0x03/0x04/0x05 로 변환되고 163B 안에 들어간다', () => {
  const sos = buildMeshPacket(POS_ENTRY);
  assert.equal(sos.ok, true);
  if (sos.ok) assert.equal(sos.packet.kind, 'sos');

  const contact = buildMeshPacket(CONTACT_ENTRY);
  assert.equal(contact.ok, true);
  if (contact.ok && contact.packet.kind === 'marker') {
    assert.equal(contact.packet.objClass, 2);
    assert.equal(contact.packet.affiliation, 1); // enemy
    assert.equal(contact.packet.symbol, 1); // inf
    assert.equal(contact.packet.confidence, 80);
    assert.equal(contact.packet.label, '표적 A');
  } else assert.fail('contact → marker packet 이어야 한다');

  const marker = buildMeshPacket(MARKER_ENTRY);
  assert.equal(marker.ok, true);
  if (marker.ok && marker.packet.kind === 'marker') {
    assert.equal(marker.packet.objClass, 1);
    assert.equal(marker.packet.symbol, 1); // lz
    assert.equal(marker.packet.label, 'HLZ 1');
  } else assert.fail('marker → marker packet 이어야 한다');

  const med = buildMeshPacket(MEDEVAC_ENTRY);
  assert.equal(med.ok, true);
  if (med.ok && med.packet.kind === 'medevac') {
    assert.deepEqual(med.packet.urgency, [0, 2, 1, 0, 0]);
    assert.equal(med.packet.equipment, 1); // B
    assert.equal(med.packet.litter, 2);
    assert.equal(med.packet.ambulatory, 1);
    assert.equal(med.packet.security, 1); // P
    assert.equal(med.packet.marking, 3); // D
    assert.equal(med.packet.nationality, 0); // 아군 군인
    assert.equal(med.packet.remarks, 'NBC 없음');
    assert.equal(med.packet.radio, 'VIPER 1');
  } else assert.fail('medevac → medevac packet 이어야 한다');

  const text = buildMeshPacket(TEXT_ENTRY);
  assert.equal(text.ok, true);
  if (text.ok && text.packet.kind === 'text') {
    assert.equal(text.packet.text, '전진 개시');
    assert.deepEqual(text.packet.pos, { lat: 37.42, lon: 126.98 });
  } else assert.fail('msg → text packet 이어야 한다');

  // 인코드 → 디코드 왕복 + 크기 상한
  for (const [name, e] of [['sos', POS_ENTRY], ['contact', CONTACT_ENTRY], ['marker', MARKER_ENTRY], ['medevac', MEDEVAC_ENTRY], ['text', TEXT_ENTRY]] as const) {
    const enc = encodeMeshEntry(e, { senderId: 10, seq: 42, timeMs: T0 });
    assert.equal(enc.ok, true, name);
    if (!enc.ok) continue;
    assert.equal(enc.bytes.length <= 163, true, `${name} ≤ 163B`);
    const dec: DecodedFrame = decodePacket(enc.bytes, T0);
    assert.equal(dec.header.senderId, 10);
    assert.equal(dec.header.seq, 42);
    assert.equal(dec.packet.kind, enc.packet.kind);
    // SOS·MEDEVAC·접촉 보고·텍스트는 ACK_REQ, 일반 마커는 없음
    const wantAck = name !== 'marker';
    assert.equal((dec.header.flags & FLAGS.ACK_REQ) !== 0, wantAck, `${name} ACK_REQ`);
  }

  // 재전송 프레임은 같은 seq + RETX 플래그
  const retx = encodeMeshEntry(POS_ENTRY, { senderId: 10, seq: 42, timeMs: T0, retransmit: true });
  assert.equal(retx.ok, true);
  if (retx.ok) {
    const dec = decodePacket(retx.bytes, T0);
    assert.equal(dec.header.seq, 42);
    assert.equal((dec.header.flags & FLAGS.RETX) !== 0, true);
  }
});

test('buildMeshPacket: MEDEVAC 이 아닌 요청은 라벨 단문 텍스트로, 0x01 위치 패킷도 만든다', () => {
  const req: MeshOutboxEntry = {
    key: 'obj:r-2', method: 'PUT', path: '/api/objects/r-2', label: '지원 요청',
    body: { kind: 'request', scope: 'all', data: { type: 'support', label: '포병 지원 요청', geom: { type: 'Point', coordinates: [126.9, 37.4] } } },
    at: T0, tries: 0,
  };
  const r = buildMeshPacket(req);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.packet.kind, 'text');
    if (r.packet.kind === 'text') assert.equal(r.packet.text, '포병 지원 요청');
  }
  const pli = buildPositionPacket({ lat: 37.42, lon: 126.98, accuracy: 8, heading: 90, speed: 1.5, alt: 55, symbol: 'inf', state: 'sos' });
  assert.equal(pli.kind, 'pli');
  assert.equal(pli.state, 1);
  assert.equal(pli.symbol, 1);
  const enc = encodePacket(pli, { senderId: 10, seq: 1, timeMs: T0 });
  assert.equal(enc.length, 28);
  assert.equal((decodePacket(enc, T0).header.flags & FLAGS.ACK_REQ) !== 0, false);
});

test('buildMeshPacket: 제외 타입은 명시적 사유를 돌려준다 (파일·DELETE·선/면·임무 등)', () => {
  const reasons = (e: MeshOutboxEntry, want: keyof typeof MESH_BLOCK_KO) => {
    const r = buildMeshPacket(e);
    assert.equal(r.ok, false, `${e.label} 은 메시 불가여야 한다`);
    if (!r.ok) assert.equal(r.reason, want, `${e.label} 사유`);
    assert.equal(Object.keys(MESH_BLOCK_KO).includes(want), true);
  };
  reasons({ ...FILE_ENTRY, file: undefined }, 'file'); // 본문 data.file
  reasons(FILE_ENTRY, 'file'); // 첨부 파일
  reasons(DELETE_ENTRY, 'method');
  const post: MeshOutboxEntry = { key: 'ack:x', method: 'POST', path: '/api/objects/x/ack', label: '수신 확인', at: T0, tries: 0 };
  reasons(post, 'method');
  const relay: MeshOutboxEntry = { key: 'relay:x', method: 'PUT', path: '/api/objects/x/relay', label: '중계', body: { kind: 'marker', data: { geom: { type: 'Point', coordinates: [127, 37] } } }, at: T0, tries: 0 };
  reasons(relay, 'path');
  reasons(LINE_ENTRY, 'geometry');
  reasons(AREA_ENTRY, 'geometry');
  reasons(TASK_ENTRY, 'kind');
  const polyContact: MeshOutboxEntry = { ...CONTACT_ENTRY, body: { kind: 'contact', data: { geom: { type: 'Polygon', coordinates: [[[127, 37], [127.1, 37], [127.1, 37.1], [127, 37]]] }, label: 'x' } } };
  reasons(polyContact, 'geometry');
  const emptyMsg: MeshOutboxEntry = { ...TEXT_ENTRY, body: { kind: 'msg', data: { text: '   ' } } };
  reasons(emptyMsg, 'empty');
  // encodeMeshEntry 도 같은 사유를 전달
  const enc = encodeMeshEntry(DELETE_ENTRY, { senderId: 10, seq: 1 });
  assert.equal(enc.ok, false);
  if (!enc.ok) assert.equal(enc.reason, 'method');
});

test('outbox 폴백: LTE 단절 시 허용 항목은 meshSent=true 로 유지, 제외 항목은 사유와 함께 대기', async () => {
  const store = new Map<string, MeshOutboxEntry>();
  const entries = [POS_ENTRY, CONTACT_ENTRY, MEDEVAC_ENTRY, TEXT_ENTRY, FILE_ENTRY, DELETE_ENTRY, LINE_ENTRY];
  for (const e of entries) store.set(e.key, e);
  let meshActive = true;
  let httpCalls = 0;
  const meshSent: string[] = [];
  const fallback: OutboxFallbackBridge = {
    active: () => meshActive,
    send: async (e) => {
      meshSent.push(e.key);
      const built = buildMeshPacket(e); // 실제 서비스는 encodeMeshEntry 단계에서 같은 규칙으로 거른다
      if (!built.ok) return { ok: false, reason: MESH_BLOCK_KO[built.reason] };
      return { ok: true };
    },
  };
  const deps: OutboxFlushDeps = {
    sendHttp: async () => { httpCalls += 1; return { kind: 'transport', message: '통신 불가' }; },
    store: {
      put: async (e) => { store.set(e.key, e); },
      del: async (k) => { store.delete(k); },
    },
    fallback,
    now: () => T0 + 100_000,
  };

  const outcomes: Record<string, string> = {};
  for (const e of entries) {
    const r = await flushOutboxEntry(store.get(e.key)!, deps);
    outcomes[e.key] = r.outcome;
  }

  // 허용 4종: mesh-sent, outbox 에 남되 meshSent=true (지우지 않는다)
  for (const e of [POS_ENTRY, CONTACT_ENTRY, MEDEVAC_ENTRY, TEXT_ENTRY]) {
    assert.equal(outcomes[e.key], 'mesh-sent', e.label);
    assert.equal(store.get(e.key)?.meshSent, true);
    assert.equal(store.get(e.key)?.meshSentAt, T0 + 100_000);
    assert.equal(store.get(e.key)?.meshBlocked, undefined);
  }
  // 제외 3종: mesh-blocked, 사유가 남고 meshSent 아님
  for (const [e, reasonKey] of [[FILE_ENTRY, 'file'], [DELETE_ENTRY, 'method'], [LINE_ENTRY, 'geometry']] as const) {
    assert.equal(outcomes[e.key], 'mesh-blocked', e.label);
    assert.equal(store.get(e.key)?.meshSent, undefined);
    assert.equal(store.get(e.key)?.meshBlocked, MESH_BLOCK_KO[reasonKey]);
    assert.equal(store.has(e.key), true, '큐에 남아 LTE 복귀를 기다린다');
  }
  assert.equal(httpCalls, entries.length); // HTTP 를 먼저 시도하고 통신 불가(0)일 때만 폴백

  // 아직 mesh 모드: 이미 meshSent 항목은 HTTP 재시도 없이 그대로 둔다
  const callsBefore = httpCalls;
  const again = await flushOutboxEntry(store.get(POS_ENTRY.key)!, deps);
  assert.equal(again.outcome, 'mesh-wait');
  assert.equal(httpCalls, callsBefore);

  // 제외 항목은 다음 주기에도 사유가 유지된다
  const blockedAgain = await flushOutboxEntry(store.get(FILE_ENTRY.key)!, deps);
  assert.equal(blockedAgain.outcome, 'mesh-blocked');
  assert.equal(store.get(FILE_ENTRY.key)?.meshBlocked, MESH_BLOCK_KO.file);
});

test('outbox 폴백: LTE 복귀 시 meshSent 항목도 같은 ID·같은 본문으로 멱등 재PUT 후 삭제', async () => {
  const store = new Map<string, MeshOutboxEntry>();
  for (const e of [POS_ENTRY, CONTACT_ENTRY, FILE_ENTRY]) store.set(e.key, e);
  let meshActive = true;
  const sendHttp = async () => ({ kind: 'transport', message: '통신 불가' }) as OutboxHttpResult;
  const puts: { key: string; method: string; path: string; body: unknown }[] = [];
  const makeDeps = (http: (e: MeshOutboxEntry) => Promise<OutboxHttpResult>): OutboxFlushDeps => ({
    sendHttp: http,
    store: {
      put: async (e) => { store.set(e.key, e); },
      del: async (k) => { store.delete(k); },
    },
    fallback: { active: () => meshActive, send: async () => ({ ok: true }) },
    now: () => T0,
  });

  // 1) LTE 단절 → mesh 로 보냄
  for (const e of [...store.values()]) await flushOutboxEntry(store.get(e.key)!, makeDeps(sendHttp));
  assert.equal(store.get(POS_ENTRY.key)?.meshSent, true);
  assert.equal(store.get(CONTACT_ENTRY.key)?.meshSent, true);

  // 2) LTE 복귀: HTTP 성공 → 같은 경로·같은 본문(같은 객체 ID)으로 재PUT → outbox 에서 삭제
  meshActive = false;
  const okHttp = async (e: MeshOutboxEntry): Promise<OutboxHttpResult> => {
    puts.push({ key: e.key, method: e.method, path: e.path, body: e.body });
    return { kind: 'ok', res: { id: e.path.split('/').pop(), data: {}, rev: 1 } };
  };
  const r1 = await flushOutboxEntry(store.get(POS_ENTRY.key)!, makeDeps(okHttp));
  assert.equal(r1.outcome, 'sent');
  assert.equal(store.has(POS_ENTRY.key), false, '멱등 재PUT 성공 후 정리');
  const r2 = await flushOutboxEntry(store.get(CONTACT_ENTRY.key)!, makeDeps(okHttp));
  assert.equal(r2.outcome, 'sent');
  assert.equal(store.has(CONTACT_ENTRY.key), false);
  assert.deepEqual(puts.map(p => p.path), ['/api/objects/sos-1', '/api/objects/c-1']);
  assert.deepEqual(puts[0].body, POS_ENTRY.body);
  assert.deepEqual(puts[1].body, CONTACT_ENTRY.body);
  assert.equal(puts.every(p => p.method === 'PUT'), true);

  // 3) LTE 정상인데 통신 불가(0)면 메시로 넘어가지 않고 재시도 대기
  store.set('pending-line', { ...LINE_ENTRY, key: 'pending-line' });
  const fail = await flushOutboxEntry(store.get('pending-line')!, makeDeps(sendHttp));
  assert.equal(fail.outcome, 'retry');
  assert.equal(store.get('pending-line')?.tries, 1);
  assert.equal(store.get('pending-line')?.meshSent, undefined);
});

test('outbox 폴백: HTTP 성공·거절·일시 오류 처리와 meshFailed 표시', async () => {
  const store = new Map<string, MeshOutboxEntry>();
  store.set('k', { ...TEXT_ENTRY, key: 'k' });
  const deps = (http: OutboxHttpResult): OutboxFlushDeps => ({
    sendHttp: async () => http,
    store: { put: async (e) => { store.set(e.key, e); }, del: async (k) => { store.delete(k); } },
    now: () => T0,
  });
  // 일시 오류(5xx) → tries+1, 유지
  assert.equal((await flushOutboxEntry(store.get('k')!, deps({ kind: 'retry', message: 'HTTP 503' }))).outcome, 'retry');
  assert.equal(store.get('k')?.tries, 1);
  // 서버 거절(403) → 삭제 + rejected
  const rej = await flushOutboxEntry(store.get('k')!, deps({ kind: 'rejected', message: '권한 없음' }));
  assert.equal(rej.outcome, 'rejected');
  if (rej.outcome === 'rejected') assert.equal(rej.reason, '권한 없음');
  assert.equal(store.has('k'), false);

  // meshFailed·해소 판정 도우미
  const failed = markMeshFailed({ ...TEXT_ENTRY, meshSent: true }, T0 + 5);
  assert.equal(failed.meshFailed, true);
  assert.equal(meshEntryResolved({ ...TEXT_ENTRY, meshSent: true, body: { rev: 3 } }, 3), true);
  assert.equal(meshEntryResolved({ ...TEXT_ENTRY, meshSent: true, body: { rev: 3 } }, 2), false);
  assert.equal(meshEntryResolved({ ...TEXT_ENTRY, meshSent: true, body: { rev: 3 } }, null), false);
  assert.equal(meshEntryResolved({ ...TEXT_ENTRY }, 3), false);
});

