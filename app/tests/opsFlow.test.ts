import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OPS_STAGE, OPS_STEPS, TARGET_QUICK_OPS, cffStage, collectOpsItems, isCffMarker, nextOpsStage, opsBoardStats,
  opsCounts, opsItemOf, requestStage, taskProgress, withCffStage,
} from '../src/features/opsFlow.ts';
import type { Position, SharedObject, Target } from '../src/types.ts';
import { makeMedevacState, medevacRequestData } from '../src/features/medevac.ts';

const obj = (id: string, kind: SharedObject['kind'], data: SharedObject['data'], created = '2026-12-20T07:00:00Z'): SharedObject => ({
  id, kind, unit_id: 'u1', scope: 'all', author_id: 'u-me', author_name: '조정원', callsign: 'ATK 01',
  data, rev: 1, seq: 1, created_at: created, updated_at: created,
});

const target = (id: string, status: string, lat = 37.55, lon = 126.97, tn = 'T1001', name = '적함 A'): Target => ({
  id, tn, name, status, type: 'ship', latitude: lat, longitude: lon, speed: 10, heading: 90,
});

// ── 4단계 정의 · 단계 매핑 ───────────────────────────────────────────────────

test('작전 흐름은 4단계이며 ① 상황 → ② 임무 → ③ 요청·실행 → ④ 보고완료 순서다', () => {
  assert.deepEqual(OPS_STEPS.map(s => s.no), [1, 2, 3, 4]);
  assert.deepEqual(OPS_STEPS.map(s => s.ko), ['상황', '임무', '요청·실행', '보고완료']);
  assert.equal(OPS_STEPS[0].long, '상황 인지');
});

test('요청 상태가 공통 단계(대기 → 진행중 → 완료/취소)로 매핑된다', () => {
  assert.equal(requestStage('sent'), 'wait');
  assert.equal(requestStage('ack'), 'wait');
  assert.equal(requestStage('approved'), 'active');
  assert.equal(requestStage('done'), 'done');
  assert.equal(requestStage('denied'), 'cancelled');
  assert.equal(requestStage('cancelled'), 'cancelled');
  assert.equal(requestStage(undefined), 'wait');
  assert.equal(OPS_STAGE.wait.ko, '대기');
  assert.equal(OPS_STAGE.active.ko, '진행중');
  assert.equal(OPS_STAGE.done.ko, '완료');
  assert.equal(nextOpsStage('wait'), 'active');
  assert.equal(nextOpsStage('active'), 'done');
  assert.equal(nextOpsStage('done'), null);
});

test('CFF 화력요청 마커는 fs.kind === cff 이고 stages 는 fs.opsStage 로 오간다', () => {
  const cff = obj('m-cff', 'marker', {
    geom: { type: 'Point', coordinates: [126.98, 37.56] },
    label: '화력요청 CFF · 81mm · 090°',
    fs: { kind: 'cff', target: { lat: 37.56, lon: 126.98 }, weapon: 'mortar81' },
  });
  assert.equal(isCffMarker(cff), true);
  assert.equal(cffStage(cff), 'wait');
  const active = withCffStage(cff, 'active');
  assert.equal((active.fs as Record<string, unknown>).opsStage, 'active');
  assert.equal(cffStage({ ...cff, data: active }), 'active');
  assert.equal(cffStage({ ...cff, data: withCffStage(cff, 'done') }), 'done');
  // 기존 마커·다른 도구(수정사격)는 CFF 가 아니다
  assert.equal(isCffMarker(obj('m-1', 'marker', { icon: 'obj' })), false);
  assert.equal(isCffMarker(obj('m-2', 'marker', { fs: { kind: 'shift' } })), false);
});

// ── ③ 요청·보고 통합 타임라인 ────────────────────────────────────────────────

const generalReq = obj('r-isr', 'request', {
  geom: { type: 'Point', coordinates: [126.99, 37.56] }, type: 'isr', priority: 'priority', status: 'sent',
  label: '정찰 · 우선', target_id: 't-1', target_name: 'T1001', mission_id: 'task-1', mission_title: '초계선 감시',
}, '2026-12-20T07:10:00Z');
const medevacReq = obj('r-med', 'request', {
  geom: { type: 'Point', coordinates: [127.0, 37.57] }, type: 'medevac', priority: 'urgent', status: 'approved',
  label: '의무후송 9-LINE · 긴급', mission_id: 'task-1', mission_title: '초계선 감시',
}, '2026-12-20T07:20:00Z');
const doneReq = obj('r-done', 'request', {
  geom: { type: 'Point', coordinates: [127.01, 37.58] }, type: 'fires', priority: 'routine', status: 'done',
}, '2026-12-20T07:00:00Z');
const cffDone = obj('m-cff2', 'marker', {
  geom: { type: 'Point', coordinates: [127.02, 37.59] }, label: '화력요청 CFF · 120mm',
  fs: { kind: 'cff', opsStage: 'done', target: { lat: 37.59, lon: 127.02 } }, mission_id: 'task-1',
}, '2026-12-20T07:05:00Z');

test('일반 요청 · CFF · 9-Line 의무후송이 한 타임라인 항목으로 같은 단계 배지를 쓴다', () => {
  const items = collectOpsItems([generalReq, medevacReq, doneReq, cffDone]);
  assert.equal(items.length, 4);
  const byId = new Map(items.map(i => [i.id, i]));
  assert.equal(byId.get('r-isr')!.stage, 'wait');
  assert.equal(byId.get('r-isr')!.stageKo, '대기');
  assert.equal(byId.get('r-med')!.source, 'medevac');
  assert.equal(byId.get('r-med')!.stageKo, '진행중');
  assert.equal(byId.get('m-cff2')!.source, 'cff');
  assert.equal(byId.get('m-cff2')!.stageKo, '완료');
  assert.equal(byId.get('r-done')!.sourceKo, '요청 · 화력 지원');
  // 진행 중(진행중 → 대기)이 완료보다 먼저, 긴급 우선
  assert.deepEqual(items.map(i => i.id), ['r-med', 'r-isr', 'm-cff2', 'r-done']);
});

test('타임라인 항목은 관련 임무·표적과 좌표를 함께 들고 있다', () => {
  const it = opsItemOf(medevacReq)!;
  assert.equal(it.missionId, 'task-1');
  assert.equal(it.missionTitle, '초계선 감시');
  assert.equal(it.lat, 37.57);
  assert.equal(it.lon, 127.0);
  const cff = opsItemOf({ ...cffDone, data: { ...cffDone.data, mission_id: undefined } })!;
  assert.equal(cff.lat, 37.59); // geom 이 없어도 fs.target 좌표로 지도 이동
  assert.equal(cff.lon, 127.02);
  assert.equal(cff.canAdvance, true);
  assert.equal(it.canAdvance, false);
});

test('임무별로 연결된 요청·CFF·후송만 모은다', () => {
  const linked = collectOpsItems([generalReq, medevacReq, doneReq, cffDone], { missionId: 'task-1' });
  assert.deepEqual(linked.map(i => i.id).sort(), ['m-cff2', 'r-isr', 'r-med']);
});

test('opsCounts: 미처리 요청·후송·CFF 와 진행 임무를 센다', () => {
  const tasks = [
    obj('task-1', 'task', { title: '초계선 감시', status: 'active' }),
    obj('task-2', 'task', { title: '항구 검문', status: 'review' }),
    obj('task-3', 'task', { title: '끝난 임무', status: 'reported' }),
  ];
  const c = opsCounts([...tasks, generalReq, medevacReq, doneReq, cffDone]);
  assert.equal(c.missions, 2);
  assert.equal(c.executing, 1);
  assert.equal(c.pendingOps, 2); // r-isr 대기 + r-med 진행중
  assert.equal(c.doneOps, 2);
  assert.equal(c.pendingMedevac, 1);
  assert.equal(c.pendingCff, 0);
});

// ── ② 임무 타임라인 4단계 진행 ───────────────────────────────────────────────

test('임무 상태가 4단계 진행(상황 → 임무 → 요청/실행 → 보고완료)으로 이어진다', () => {
  const at = (status: string) => taskProgress(obj('t', 'task', { title: 'x', status }));
  assert.deepEqual(at('draft'), { step: 2, done: [true, false, false, false], closed: false, cancelled: false });
  assert.deepEqual(at('review'), { step: 2, done: [true, false, false, false], closed: false, cancelled: false });
  assert.deepEqual(at('plan'), { step: 2, done: [true, false, false, false], closed: false, cancelled: false });
  assert.deepEqual(at('approved'), { step: 3, done: [true, true, false, false], closed: false, cancelled: false });
  assert.deepEqual(at('active'), { step: 3, done: [true, true, false, false], closed: false, cancelled: false });
  assert.deepEqual(at('done'), { step: 4, done: [true, true, true, false], closed: false, cancelled: false });
  assert.deepEqual(at('returned'), { step: 4, done: [true, true, true, false], closed: false, cancelled: false });
  assert.deepEqual(at('reported'), { step: 4, done: [true, true, true, true], closed: true, cancelled: false });
  assert.deepEqual(at('cancelled'), { step: 1, done: [true, false, false, false], closed: true, cancelled: true });
});

// ── ④ 현황 → 작전 보드 ──────────────────────────────────────────────────────

test('opsBoardStats: 활성 접촉 → 진행 임무 → 미처리 요청/후송 → 가용 인원·장비', () => {
  const now = Date.parse('2026-12-20T07:30:00Z');
  const positions: Position[] = [
    { user_id: 'u2', username: 't1', display_name: '팀원1', callsign: '독수리2', unit_id: 'u1', role: 'member', lat: 37.55, lon: 126.97, accuracy: 5, heading: 0, speed: 0, symbol: 'per', state: null, t: now - 5_000 },
    { user_id: 'u3', username: 't2', display_name: '팀원2', callsign: '독수리3', unit_id: 'u1', role: 'member', lat: 37.56, lon: 126.98, accuracy: 5, heading: 0, speed: 0, symbol: 'per', state: null, t: now - 999_000 },
  ] as Position[];
  const objects = [
    obj('task-1', 'task', { title: '초계선 감시', status: 'active' }),
    generalReq, medevacReq, cffDone,
    obj('ready-1', 'ready', { unit_id: 'u1', unit_name: '알파팀', present: 8, total: 10, ammo: 80, fuel: 70, equipment: 'ok' }),
    obj('ready-2', 'ready', { unit_id: 'u2', unit_name: '브라보팀', present: 5, total: 6, ammo: 20, fuel: 90, equipment: 'limited' }),
  ];
  const targets = [
    target('own_ship_01', 'friendly', 37.5536, 126.9696, '자함', '자함'),
    target('t-1', 'enemy', 37.556, 126.972),
    target('t-2', 'unidentified', 37.563, 126.98, 'T1002', '미상 접촉'),
    target('t-3', 'friendly', 37.55, 126.97),
  ];
  const s = opsBoardStats({ targets, objects, positions, from: { lat: 37.5536, lon: 126.9696 }, now });
  assert.equal(s.activeContacts, 2);
  assert.equal(s.enemies, 1);
  assert.equal(s.unknowns, 1);
  assert.equal(s.nearest?.id, 't-1');
  assert.ok(s.nearest!.km != null && s.nearest!.km < 1);
  assert.equal(s.missions, 1);
  assert.equal(s.pendingOps, 2);
  assert.equal(s.pendingMedevac, 1);
  assert.equal(s.liveTeam, 1);
  assert.equal(s.totalTeam, 2);
  assert.equal(s.readyUnits, 2);
  assert.equal(s.readyOk, 1);
  assert.equal(s.present, 13);
  assert.equal(s.total, 16);
});

test('표적 빠른 액션은 ② 임무 생성 · ③ 화력·유도 · ③ 9L 의무후송 · ① 추적을 제공한다', () => {
  assert.deepEqual(TARGET_QUICK_OPS.map(q => q.key), ['task', 'fire', 'medevac', 'track']);
  assert.equal(TARGET_QUICK_OPS[0].no, 2);
  assert.equal(TARGET_QUICK_OPS[1].no, 3);
  assert.equal(TARGET_QUICK_OPS[2].no, 3);
  assert.equal(TARGET_QUICK_OPS[3].no, 1);
});

test('임무 허브에서 보낸 9-Line 요청은 mission_id 로 그 임무에 연결된다', () => {
  const s = makeMedevacState({ pickup: { lat: 37.56, lon: 126.98 }, radio: '전체망 / ATK 01' });
  const plain = medevacRequestData(s, { mgrs: '52SDG' })!;
  assert.equal(plain.mission_id, undefined);
  const linked = medevacRequestData(s, { mgrs: '52SDG', mission: { id: 'task-1', title: '초계선 ALPHA 감시' } })!;
  assert.equal(linked.mission_id, 'task-1');
  assert.equal(linked.mission_title, '초계선 ALPHA 감시');
  // 9-Line 요청도 통합 타임라인에서 의무후송 항목(진행중 단계)으로 잡힌다
  const it = opsItemOf(obj('r-med-2', 'request', { ...linked, status: 'approved' }))!;
  assert.equal(it.source, 'medevac');
  assert.equal(it.stage, 'active');
  assert.equal(it.missionId, 'task-1');
});
