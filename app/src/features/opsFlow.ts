/**
 * 4단계 작전 흐름(① 상황 인지 → ② 임무 하달 → ③ 요청·화력·후송 실행 → ④ 현황·보고)의 순수 계산.
 *
 * 이 파일은 런타임 import 가 없다 (node --test 로 시험: app/tests/opsFlow.test.ts).
 * 타입만 types.ts 에서 가져온다(실행 시 지워짐).
 * 게이트웨이 스키마는 바꾸지 않는다 — 기존 request / marker / task 객체의 데이터를 그대로 읽는다.
 */
import type { Position, SharedObject, Target } from '../types';

export type OpsStepKey = 'sitrep' | 'mission' | 'execute' | 'report';

export interface OpsStepDef {
  key: OpsStepKey;
  no: 1 | 2 | 3 | 4;
  /** 짧은 이름 (흐름 막대) */
  ko: string;
  /** 아주 짧은 이름 (좁은 화면·compact 막대) */
  short: string;
  /** 긴 이름 (설명·제목) */
  long: string;
}

/** 작전 흐름 4단계 — 모든 화면의 진행 막대·현황 보드·임무 타임라인이 이 정의를 함께 쓴다 */
export const OPS_STEPS: OpsStepDef[] = [
  { key: 'sitrep', no: 1, ko: '상황', short: '상황', long: '상황 인지' },
  { key: 'mission', no: 2, ko: '임무', short: '임무', long: '임무 하달' },
  { key: 'execute', no: 3, ko: '요청·실행', short: '요청', long: '요청·화력·후송' },
  { key: 'report', no: 4, ko: '보고완료', short: '보고', long: '현황·보고' },
];

/** 요청 · CFF · 9-Line 이 공통으로 쓰는 단계 (대기 → 진행중 → 완료) */
export type OpsStage = 'wait' | 'active' | 'done' | 'cancelled';

export const OPS_STAGE: Record<OpsStage, { ko: string; tone: string }> = {
  wait: { ko: '대기', tone: 'order' },
  active: { ko: '진행중', tone: 'live' },
  done: { ko: '완료', tone: 'done' },
  cancelled: { ko: '취소', tone: 'off' },
};

/** 다음 단계 (대기 → 진행중 → 완료). 완료·취소는 없음 */
export function nextOpsStage(stage: OpsStage): OpsStage | null {
  if (stage === 'wait') return 'active';
  if (stage === 'active') return 'done';
  return null;
}

export const REQ_TYPE_KO: Record<string, string> = {
  medevac: '의무후송', qrf: '병력 증원', isr: '정찰·감시', fires: '화력 지원', cas: '근접항공지원', resupply: '재보급',
};

export const PRIORITY_KO: Record<string, string> = { urgent: '긴급', priority: '우선', routine: '통상' };

/** 일반 요청 상태(서버 REQUEST_STATES) → 통합 단계 */
export function requestStage(status?: string): OpsStage {
  switch (String(status || 'sent')) {
    case 'approved': return 'active';
    case 'done': return 'done';
    case 'denied':
    case 'cancelled': return 'cancelled';
    case 'ack':
    case 'sent':
    default: return 'wait';
  }
}

/** 화력요청(CFF)은 기존 공유 객체 marker(data.fs.kind === 'cff')로 전달된다 */
export function isCffMarker(o: SharedObject): boolean {
  if (o.kind !== 'marker') return false;
  const fs = o.data.fs;
  return !!fs && typeof fs === 'object' && (fs as Record<string, unknown>).kind === 'cff';
}

/** CFF 단계: 마커 데이터의 fs.opsStage (없으면 대기) */
export function cffStage(o: SharedObject): OpsStage {
  const fs = o.data.fs;
  const s = fs && typeof fs === 'object' ? String((fs as Record<string, unknown>).opsStage || 'wait') : 'wait';
  return s === 'active' || s === 'done' || s === 'cancelled' ? s : 'wait';
}

/** CFF 마커 데이터를 다음 단계로 바꾼 새 데이터 (기존 PUT /api/objects/{id} 로 저장) */
export function withCffStage(o: SharedObject, stage: OpsStage): SharedObject['data'] {
  const fs = o.data.fs && typeof o.data.fs === 'object' ? { ...(o.data.fs as Record<string, unknown>) } : {};
  return { ...o.data, fs: { ...fs, opsStage: stage } };
}

function pointOf(o: SharedObject): { lat: number; lon: number } | null {
  const g = o.data.geom;
  if (g?.type === 'Point' && Array.isArray(g.coordinates)) return { lat: g.coordinates[1], lon: g.coordinates[0] };
  if (isCffMarker(o)) {
    const t = (o.data.fs as Record<string, unknown>).target as { lat?: unknown; lon?: unknown } | undefined;
    if (t && Number.isFinite(Number(t.lat)) && Number.isFinite(Number(t.lon))) return { lat: Number(t.lat), lon: Number(t.lon) };
  }
  return null;
}

export interface OpsItem {
  id: string;
  source: 'request' | 'cff' | 'medevac';
  /** 짧은 출처 이름: 요청 · 정찰·감시 / 화력요청(CFF) / 9-Line 의무후송 */
  sourceKo: string;
  /** 항목 제목 (요청 종류·CFF 제원·9-Line 라벨) */
  title: string;
  author: string;
  at: string;
  stage: OpsStage;
  stageKo: string;
  tone: string;
  priority?: string;
  missionId?: string;
  missionTitle?: string;
  targetId?: string;
  targetName?: string;
  lat?: number;
  lon?: number;
  pending?: boolean;
  note?: string;
  /** 목록에서 1탭으로 단계를 넘길 수 있는가 (CFF 마커는 클라이언트 데이터 갱신) */
  canAdvance: boolean;
}

/** 공유 객체 하나를 요청·보고 타임라인 항목으로 바꾼다. 요청·CFF 가 아니면 null */
export function opsItemOf(o: SharedObject): OpsItem | null {
  const p = pointOf(o);
  if (o.kind === 'request') {
    const type = String(o.data.type || '');
    const medevac = type === 'medevac';
    const stage = requestStage(o.data.status);
    const missionId = o.data.mission_id ? String(o.data.mission_id) : undefined;
    const targetId = o.data.target_id ? String(o.data.target_id) : undefined;
    return {
      id: o.id,
      source: medevac ? 'medevac' : 'request',
      sourceKo: medevac ? '9-Line 의무후송' : `요청 · ${REQ_TYPE_KO[type] || '지원'}`,
      title: medevac ? String(o.data.label || '9-Line 의무후송') : String(REQ_TYPE_KO[type] || o.data.label || '요청'),
      author: o.callsign || o.author_name || '',
      at: o.created_at,
      stage,
      stageKo: OPS_STAGE[stage].ko,
      tone: OPS_STAGE[stage].tone,
      priority: o.data.priority ? String(o.data.priority) : undefined,
      missionId,
      missionTitle: o.data.mission_title ? String(o.data.mission_title) : undefined,
      targetId,
      targetName: o.data.target_name ? String(o.data.target_name) : undefined,
      lat: p?.lat, lon: p?.lon,
      pending: o.pending,
      note: o.data.note ? String(o.data.note) : undefined,
      canAdvance: false,
    };
  }
  if (isCffMarker(o)) {
    const stage = cffStage(o);
    return {
      id: o.id,
      source: 'cff',
      sourceKo: '화력요청(CFF)',
      title: String(o.data.label || '화력요청(CFF)'),
      author: o.callsign || o.author_name || '',
      at: o.created_at,
      stage,
      stageKo: OPS_STAGE[stage].ko,
      tone: OPS_STAGE[stage].tone,
      priority: stage === 'wait' || stage === 'active' ? 'urgent' : undefined,
      missionId: o.data.mission_id ? String(o.data.mission_id) : undefined,
      missionTitle: o.data.mission_title ? String(o.data.mission_title) : undefined,
      targetId: o.data.target_id ? String(o.data.target_id) : undefined,
      targetName: o.data.target_name ? String(o.data.target_name) : undefined,
      lat: p?.lat, lon: p?.lon,
      pending: o.pending,
      note: String(o.data.note || ''),
      canAdvance: true,
    };
  }
  return null;
}

const STAGE_ORDER: Record<OpsStage, number> = { active: 0, wait: 1, done: 2, cancelled: 3 };

/** 요청·CFF·9-Line 을 한 타임라인으로 합친다. 진행 중(진행중 → 대기) 먼저, 긴급 우선, 최신 순 */
export function collectOpsItems(objects: SharedObject[] | Record<string, SharedObject>, opts: { missionId?: string } = {}): OpsItem[] {
  const list = Array.isArray(objects) ? objects : Object.values(objects);
  const items: OpsItem[] = [];
  for (const o of list) {
    const it = opsItemOf(o);
    if (!it) continue;
    if (opts.missionId && it.missionId !== opts.missionId) continue;
    items.push(it);
  }
  const urgent = (i: OpsItem) => (i.priority === 'urgent' ? 0 : 1);
  return items.sort((a, b) => STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage]
    || urgent(a) - urgent(b)
    || String(b.at).localeCompare(String(a.at)));
}

/** 작전 흐름 막대·현황 보드의 숫자 */
export interface OpsCounts {
  /** 진행 중(보고 전) 임무 수 */
  missions: number;
  /** 지금 돌고 있는 임무(수행 중) */
  executing: number;
  /** 미처리 요청·화력·후송 (대기+진행중) */
  pendingOps: number;
  /** 완료된 요청·화력·후송 */
  doneOps: number;
  /** 9-Line 의무후송 미처리 */
  pendingMedevac: number;
  /** CFF 미처리 */
  pendingCff: number;
}

export function isOpenTask(o: SharedObject): boolean {
  return o.kind === 'task' && !['reported', 'cancelled'].includes(String(o.data.status || 'draft'));
}

export function opsCounts(objects: SharedObject[] | Record<string, SharedObject>): OpsCounts {
  const list = Array.isArray(objects) ? objects : Object.values(objects);
  const tasks = list.filter(isOpenTask);
  const items = collectOpsItems(list);
  const openOps = items.filter(i => i.stage === 'wait' || i.stage === 'active');
  return {
    missions: tasks.length,
    executing: tasks.filter(t => String(t.data.status) === 'active').length,
    pendingOps: openOps.length,
    doneOps: items.filter(i => i.stage === 'done').length,
    pendingMedevac: openOps.filter(i => i.source === 'medevac').length,
    pendingCff: openOps.filter(i => i.source === 'cff').length,
  };
}

/** 임무 하나의 4단계 진행: 1.상황 → 2.임무 → 3.요청/실행 → 4.보고완료 */
export interface TaskProgress {
  /** 지금 보고 있는 단계 (1~4) */
  step: 1 | 2 | 3 | 4;
  /** 단계별 완료 여부 (길이 4) */
  done: boolean[];
  /** 결과 보고까지 끝나 닫힘 */
  closed: boolean;
  cancelled: boolean;
}

const HANDED = new Set(['approved', 'assigned', 'accepted', 'active', 'done', 'aborted', 'returned', 'reported']);

export function taskProgress(o: SharedObject): TaskProgress {
  const s = String(o.data.status || 'draft');
  if (s === 'cancelled') return { step: 1, done: [true, false, false, false], closed: true, cancelled: true };
  const reported = s === 'reported';
  const finishing = s === 'done' || s === 'aborted' || s === 'returned';
  const handed = HANDED.has(s);
  const execDone = finishing || reported;
  const done = [true, handed, execDone, reported];
  const step: 1 | 2 | 3 | 4 = !handed ? 2 : !execDone ? 3 : 4;
  return { step, done, closed: reported, cancelled: false };
}

export interface OpsBoardInput {
  /** 작전구역 안 표적 (자함 포함) */
  targets: Target[];
  objects: SharedObject[] | Record<string, SharedObject>;
  positions: Position[];
  /** 기준 위치 (내 GPS 또는 자함) */
  from?: { lat: number; lon: number } | null;
  now?: number;
}

export interface OpsBoardStats extends OpsCounts {
  /** 적·위험 */
  enemies: number;
  /** 미식별 */
  unknowns: number;
  /** 활성 접촉 (적 + 미식별) */
  activeContacts: number;
  nearest: { id: string; label: string; km: number | null } | null;
  /** 위치가 살아 있는 팀원 / 전체 위치 보고 */
  liveTeam: number;
  totalTeam: number;
  /** 가장 최근 전투력 보고가 정상인 제대 수 / 보고한 제대 수 */
  readyOk: number;
  readyUnits: number;
  /** 전투력 보고 인원 합 (보고한 제대 기준) */
  present: number;
  total: number;
}

/** 상태 카드 설명에 쓰는 짧은 거리 표기 */
export function kmText(km: number | null | undefined): string {
  if (km == null || !Number.isFinite(km)) return '-';
  return km < 1 ? `${Math.round(km * 1000)}m` : `${km.toFixed(km < 100 ? 1 : 0)}km`;
}

function distKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const R = 6371;
  const dLat = ((bLat - aLat) * Math.PI) / 180;
  const dLon = ((bLon - aLon) * Math.PI) / 180;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos((aLat * Math.PI) / 180) * Math.cos((bLat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

const isOwn = (t: Target) => t.id === 'own_ship_01' || t.id === 'own_ship' || t.id === '자함';

/** 현황 화면 맨 위 4단계 작전 보드의 숫자를 한 번에 계산한다 */
export function opsBoardStats(input: OpsBoardInput): OpsBoardStats {
  const { targets, objects, positions, from, now } = input;
  const counts = opsCounts(objects);
  const threats = targets.filter(t => !isOwn(t) && !['friendly', 'neutral'].includes(String(t.status || '')));
  const enemies = threats.filter(t => t.status === 'enemy' || t.status === 'danger').length;
  const unknowns = threats.length - enemies;
  let nearest: OpsBoardStats['nearest'] = null;
  if (threats.length) {
    let best: { t: Target; km: number | null } | null = null;
    for (const t of threats) {
      const km = from ? distKm(from.lat, from.lon, t.latitude, t.longitude) : null;
      if (!best || (km != null && (best.km == null || km < best.km))) best = { t, km };
    }
    if (best) nearest = { id: best.t.id, label: best.t.tn && best.t.tn !== '자함' ? best.t.tn : best.t.name || best.t.id, km: best.km };
  }
  const at = now ?? Date.now();
  const liveTeam = positions.filter(p => (at - p.t) / 1000 < 45).length;
  const list = Array.isArray(objects) ? objects : Object.values(objects);
  const latestReady = new Map<string, SharedObject>();
  for (const o of list.filter(x => x.kind === 'ready').sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))) {
    const u = String(o.data.unit_id || o.unit_id);
    if (!latestReady.has(u)) latestReady.set(u, o);
  }
  let readyOk = 0, present = 0, total = 0;
  for (const o of latestReady.values()) {
    if (String(o.data.equipment || 'ok') === 'ok') readyOk++;
    present += Number(o.data.present) || 0;
    total += Number(o.data.total) || 0;
  }
  return {
    ...counts, enemies, unknowns, activeContacts: threats.length, nearest,
    liveTeam, totalTeam: positions.length, readyOk, readyUnits: latestReady.size, present, total,
  };
}

/** 접촉·표적에 붙는 다음 단계 빠른 액션 (① 상황 → ② 임무 → ③ 화력·후송) */
export interface QuickOp {
  key: 'task' | 'fire' | 'medevac' | 'track';
  no: 1 | 2 | 3;
  label: string;
  title: string;
}

export const TARGET_QUICK_OPS: QuickOp[] = [
  { key: 'task', no: 2, label: '임무 생성', title: '이 표적으로 임무를 만든다 (② 임무 하달)' },
  { key: 'fire', no: 3, label: '화력·유도', title: '이 표적으로 화력요청(CFF)·유도 (③ 요청·실행)' },
  { key: 'medevac', no: 3, label: '9L 의무후송', title: '이 위치로 9-Line 의무후송 (③ 요청·실행)' },
  { key: 'track', no: 1, label: '추적', title: '이 표적을 지도에서 추적 고정 (① 상황 인지)' },
];
