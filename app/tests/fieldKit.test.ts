import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EQUIPMENT, MARKING, NATIONALITY_OPTIONS, PATIENT_KINDS, PRIORITY_KO, SECURITY, URGENCY,
  formatMedevacLines, formatMedevacText, hlzMarkerData, makeMedevacState, medevacIssues, medevacPriority,
  medevacRequestData, patientTypeTotal, totalPatients,
} from '../src/features/medevac.ts';
import {
  HLZ_GRADE_KO, HLZ_SLOPE_CAUTION_MAX, HLZ_SLOPE_GOOD_MAX, analyzeHlzElevations, gradeHlz, hlzOverlayFeatures,
  hlzRing, hlzSamplePoints, movePoint as hlzMove, sampleHlz,
} from '../src/map/hlz.ts';
import {
  KN_TO_MPS, bloodhoundOverlay, bloodhoundText, buildGeofenceRules, computeBloodhound, degToMil, distanceM,
  evaluateGeofences, fmtEta, geofenceCircleRing, geofenceContains, geofenceOverlayFeatures, movePoint,
  pointInRing, shapeFromAreaObject, type GeofenceRule, type GeofenceTrack,
} from '../src/features/fieldTools.ts';

const near = (a: number, b: number, eps: number, msg?: string) =>
  assert.ok(Math.abs(a - b) <= eps, `${msg || ''} expected ${a} ≈ ${b} (±${eps})`);

const O = { lat: 37.5, lon: 127.0 };

// ── 9-Line MEDEVAC ────────────────────────────────────────────────────────────

test('9-Line 코드표는 표준 NATO/미군 약호를 담는다', () => {
  assert.deepEqual(URGENCY.map(u => u.code), ['A', 'B', 'C', 'D', 'E']);
  assert.deepEqual(EQUIPMENT.map(u => u.code), ['A', 'B', 'C', 'D']);
  assert.deepEqual(PATIENT_KINDS.map(u => u.code), ['L', 'A']);
  assert.deepEqual(SECURITY.map(u => u.code), ['N', 'P', 'E', 'X']);
  assert.deepEqual(MARKING.map(u => u.code), ['A', 'B', 'C', 'D']);
  assert.equal(URGENCY[0].ko, '긴급수술');
  assert.equal(EQUIPMENT[1].ko, '호이스트');
  assert.equal(SECURITY[2].ko, '적 교전 중');
  assert.equal(MARKING[1].ko, '연막');
  assert.ok(NATIONALITY_OPTIONS.includes('아군 군인'));
});

test('makeMedevacState 기본값과 환자 수 합산', () => {
  const s = makeMedevacState({ pickup: O, radio: '전체망 / 독수리' });
  assert.equal(totalPatients(s), 1);
  assert.equal(patientTypeTotal(s), 1);
  assert.equal(s.equipment, 'A');
  assert.equal(s.security, 'N');
  assert.equal(s.marking, 'D');
  const a = makeMedevacState({ urgency: 'A' });
  assert.deepEqual(a.urgency, { A: 1, B: 0, C: 0, D: 0, E: 0 });
});

test('formatMedevacLines 9줄 각 항목에 좌표·약호·설명이 들어간다', () => {
  const s = makeMedevacState({ pickup: O, radio: '전체망 / 독수리', urgency: 'A' });
  s.urgency = { A: 1, B: 2, C: 0, D: 0, E: 0 };
  s.equipment = 'B';
  s.litter = 2;
  s.ambulatory = 1;
  s.security = 'P';
  s.marking = 'B';
  s.nationality = '아군 군인';
  s.remarks = '해안 모래사장 · 고압선 북측';
  const l = formatMedevacLines(s, { mgrs: '52S DG 12345 67890' });
  assert.ok(l.line1.includes('MGRS 52S DG 12345 67890'));
  assert.ok(l.line1.includes('37.50000, 127.00000'));
  assert.equal(l.line2, '전체망 / 독수리');
  assert.equal(l.line3, 'A-1 B-2 C-0 D-0 E-0 (긴급수술 1명 · 긴급 2명)');
  assert.equal(l.line4, 'B (호이스트)');
  assert.equal(l.line5, 'L-2 A-1 (들것 2 · 도보 1)');
  assert.equal(l.line6, 'P (적 가능)');
  assert.equal(l.line7, 'B (연막)');
  assert.equal(l.line8, '아군 군인');
  assert.equal(l.line9, '해안 모래사장 · 고압선 북측');

  const text = formatMedevacText(s, { mgrs: '52S DG 12345 67890' });
  for (let i = 1; i <= 9; i++) assert.ok(text.split('\n').some(line => line.startsWith(`${i}. `)), `line ${i}`);
  assert.ok(text.startsWith('9-LINE MEDEVAC'));
});

test('환자 수·긴급도에서 우선순위(urgent/priority/routine)를 정한다', () => {
  const p = (u: Partial<Record<'A' | 'B' | 'C' | 'D' | 'E', number>>) => medevacPriority({ urgency: { A: 0, B: 0, C: 0, D: 0, E: 0, ...u } });
  assert.equal(p({ A: 1 }), 'urgent');
  assert.equal(p({ B: 2 }), 'urgent');
  assert.equal(p({ C: 1 }), 'priority');
  assert.equal(p({ D: 1 }), 'routine');
  assert.equal(p({ E: 3 }), 'routine');
  assert.equal(p({ C: 1, B: 1 }), 'urgent');
  assert.equal(PRIORITY_KO.urgent, '긴급');
});

test('medevacIssues 는 픽업지·무선·환자 수 불일치를 잡아낸다', () => {
  const s = makeMedevacState();
  const issues = medevacIssues(s);
  assert.ok(issues.some(x => x.includes('L1')));
  assert.ok(issues.some(x => x.includes('L2')));
  s.pickup = O;
  s.radio = '전체망';
  assert.deepEqual(medevacIssues(s), []);
  s.litter = 2; // L3=1명, L5=2명
  assert.ok(medevacIssues(s).some(x => x.includes('L5')));
  s.urgency = { A: 0, B: 0, C: 0, D: 0, E: 0 };
  s.litter = 0; s.ambulatory = 0;
  assert.ok(medevacIssues(s).some(x => x.includes('0명')));
});

test('medevacRequestData 는 기존 request 객체 스키마(fields l2~l9)와 호환된다', () => {
  const s = makeMedevacState({ pickup: O, radio: '전체망 / 독수리', urgency: 'B' });
  const d = medevacRequestData(s, { mgrs: '52S DG 12345 67890' });
  assert.ok(d);
  assert.equal(d.type, 'medevac');
  assert.equal(d.priority, 'urgent');
  assert.deepEqual(d.geom, { type: 'Point', coordinates: [127.0, 37.5] });
  assert.equal(d.label, '의무후송 9-LINE · 긴급');
  assert.ok(d.fields.l2.includes('전체망'));
  assert.ok(d.fields.l3.startsWith('A-0 B-1'));
  assert.equal(d.fields.l4, 'A (없음)');
  assert.equal(d.fields.l5, 'L-1 A-0 (들것 1 · 도보 0)');
  assert.ok(d.note.includes('9-LINE MEDEVAC'));
  assert.equal(d.medevac.urgency.B, 1);
  assert.equal(d.medevac.pickup.lat, 37.5);
  assert.equal(d.medevac.mgrs, '52S DG 12345 67890');
  assert.equal(medevacRequestData(makeMedevacState()), null); // 픽업지 없음
});

test('hlzMarkerData 는 판정에 맞는 색·아이콘과 요약을 만든다', () => {
  const m = hlzMarkerData(O, { mgrs: '52S DG 12345 67890', assessment: { grade: 'caution', gradeKo: '주의', slopeDeg: 9.4, spreadM: 12.5, approachDeg: 88.6 } });
  assert.equal(m.icon, 'lz');
  assert.equal(m.color, '#f5b94a');
  assert.ok(m.label.startsWith('HLZ · 주의'));
  assert.ok(m.note.includes('9.4°'));
  assert.ok(m.note.includes('12.5m'));
  assert.ok(m.note.includes('89°'));
  assert.ok(m.note.includes('MGRS 52S DG 12345 67890'));
  assert.equal(m.hlz?.grade, 'caution');
  const unknown = hlzMarkerData(O);
  assert.equal(unknown.color, '#94a3b8');
  assert.ok(unknown.note.includes('미확인'));
});

// ── HLZ 경사도 ───────────────────────────────────────────────────────────────

test('hlzSamplePoints 는 반경 50m 안 13점(중심+내측 4+외측 8)을 만든다', () => {
  const pts = hlzSamplePoints(O, 50);
  assert.equal(pts.length, 13);
  assert.deepEqual(pts[0], { ...O, dx: 0, dy: 0, distM: 0, bearingDeg: 0 });
  const inner = pts.slice(1, 5);
  const outer = pts.slice(5);
  for (const p of inner) { near(p.distM, 25, 0.001); near(distanceM(O, p), 25, 0.05); }
  for (const p of outer) { near(p.distM, 50, 0.001); near(distanceM(O, p), 50, 0.05); }
  assert.deepEqual(inner.map(p => p.bearingDeg), [0, 90, 180, 270]);
  assert.deepEqual(outer.map(p => p.bearingDeg), [0, 45, 90, 135, 180, 225, 270, 315]);
  const east = outer[2]; // 90° → 동쪽
  near(east.dx, 50, 0.01);
  near(east.dy, 0, 0.01);
  near(east.lon, O.lon + 50 / (111320 * Math.cos(O.lat * Math.PI / 180)), 1e-4);
  const ring = hlzRing(O, 50);
  assert.equal(ring[0][0], ring[ring.length - 1][0]);
  assert.equal(ring[0][1], ring[ring.length - 1][1]);
});

test('gradeHlz 경계: ≤7° 양호, 7~15° 주의, >15° 착륙 불가', () => {
  assert.equal(gradeHlz(0), 'good');
  assert.equal(gradeHlz(HLZ_SLOPE_GOOD_MAX), 'good');
  assert.equal(gradeHlz(HLZ_SLOPE_GOOD_MAX + 0.01), 'caution');
  assert.equal(gradeHlz(HLZ_SLOPE_CAUTION_MAX), 'caution');
  assert.equal(gradeHlz(HLZ_SLOPE_CAUTION_MAX + 0.01), 'unsuitable');
  assert.equal(gradeHlz(null), 'unknown');
  assert.equal(HLZ_GRADE_KO.unsuitable, '착륙 불가');
});

/** 선형 경사면: 동쪽으로 slopeDeg 만큼 오르는 지형의 13개 표본 고도 */
function slopeElevations(slopeDeg: number, center = O, radiusM = 50): number[] {
  const k = Math.tan(slopeDeg * Math.PI / 180);
  return hlzSamplePoints(center, radiusM).map(p => 100 + p.dx * k);
}

test('평탄 지형은 경사 0°·양호·진입 방향 없음', () => {
  const a = analyzeHlzElevations(O, new Array(13).fill(100));
  assert.equal(a.grade, 'good');
  assert.equal(a.gradeKo, '양호');
  near(a.slopeDeg!, 0, 1e-6);
  near(a.planeSlopeDeg!, 0, 1e-6);
  near(a.spreadM!, 0, 1e-6);
  assert.equal(a.approachDeg, null);
  assert.ok(a.approachNote.includes('평탄'));
  assert.equal(a.fallback, false);
  assert.equal(a.validCount, 13);
});

test('동쪽 오르막 5°는 양호, 최대 경사·평면 경사 ≈ 5°, 권장 진입은 오르막(동=090°)', () => {
  const a = analyzeHlzElevations(O, slopeElevations(5));
  assert.equal(a.grade, 'good');
  near(a.slopeDeg!, 5, 0.05);
  near(a.planeSlopeDeg!, 5, 0.05);
  near(a.spreadM!, 100 * Math.tan(5 * Math.PI / 180), 0.05);
  near(a.approachDeg!, 90, 0.5);
  assert.ok(a.approachNote.includes('오르막'));
  assert.ok(a.approachNote.includes('090°'));
});

test('10° 경사는 주의, 20° 경사는 착륙 불가', () => {
  const a10 = analyzeHlzElevations(O, slopeElevations(10));
  assert.equal(a10.grade, 'caution');
  assert.equal(a10.gradeKo, '주의');
  near(a10.slopeDeg!, 10, 0.05);
  const a20 = analyzeHlzElevations(O, slopeElevations(20));
  assert.equal(a20.grade, 'unsuitable');
  assert.equal(a20.gradeKo, '착륙 불가');
  assert.ok(a20.message.includes('15°'));
  near(a20.slopeDeg!, 20, 0.1);
});

test('북쪽 오르막이면 권장 진입 방향은 000°, 최대 경사는 경사 가장 큰 쌍에서 나온다', () => {
  const k = Math.tan(8 * Math.PI / 180);
  const elevs = hlzSamplePoints(O, 50).map(p => 50 + p.dy * k);
  const a = analyzeHlzElevations(O, elevs);
  near(a.approachDeg!, 0, 0.5);
  assert.equal(a.grade, 'caution');
  // 한 점만 크게 솟으면 쌍 경사의 최대값이 평면 경사보다 커진다
  const spike = new Array(13).fill(10);
  spike[7] = 40; // 외측 동(90°) 50m 지점 +30m — 중심에서 50m, 내측 동(25m)에서 25m
  const b = analyzeHlzElevations(O, spike);
  assert.ok(b.slopeDeg! > b.planeSlopeDeg!);
  near(b.slopeDeg!, Math.atan(30 / 25) * 180 / Math.PI, 0.1);
  assert.equal(b.grade, 'unsuitable');
});

test('DEM 실패·부분 누락: 전부 없으면 판정 불가 안내, 5점 미만도 판정 불가, 일부면 참고용', () => {
  const none = analyzeHlzElevations(O, new Array(13).fill(null));
  assert.equal(none.grade, 'unknown');
  assert.equal(none.slopeDeg, null);
  assert.equal(none.validCount, 0);
  assert.ok(none.message.includes('DEM'));

  const few = analyzeHlzElevations(O, [100, 100, 100, 100, null, null, null, null, null, null, null, null, null]);
  assert.equal(few.grade, 'unknown');
  assert.ok(few.message.includes('부족'));

  const partial = slopeElevations(5).map((e, i) => (i % 4 === 0 ? null : e)); // 4점 누락, 9점 유효
  const p = analyzeHlzElevations(O, partial);
  assert.equal(p.fallback, true);
  assert.equal(p.validCount, 9);
  assert.equal(p.grade, 'good');
  assert.ok(p.message.includes('일부 DEM 고도 누락'));
});

test('sampleHlz 는 los.ts DEM 샘플러(elevationAt)를 재사용하고 실패를 폴백으로 바꾼다', async () => {
  let calls = 0;
  const flat = { elevationAt: async () => { calls++; return 120; } };
  const a = await sampleHlz(O, flat);
  assert.equal(calls, 13);
  assert.equal(a.grade, 'good');
  near(a.minElevM!, 120, 1e-6);

  const offline = { elevationAt: async () => null };
  const b = await sampleHlz(O, offline);
  assert.equal(b.grade, 'unknown');
  assert.ok(b.message.includes('DEM'));

  const flaky = { elevationAt: async (lat: number, lon: number) => { if (lon > O.lon) throw new Error('tile'); return 100 + (lat - O.lat) * 11132; } };
  const c = await sampleHlz(O, flaky);
  assert.equal(c.fallback, true);
  assert.ok(c.slopeDeg != null);
});

test('hlzOverlayFeatures 는 반경 원·중심·판정 라벨·진입 화살선을 만든다', () => {
  const a = analyzeHlzElevations(O, slopeElevations(10));
  const feats = hlzOverlayFeatures(a);
  const area = feats.find(f => f.properties.field === 'area');
  assert.equal(area?.geometry.type, 'Polygon');
  assert.equal(area?.properties.color, '#f5b94a');
  assert.ok(feats.some(f => f.properties.field === 'pt'));
  assert.ok(feats.some(f => f.properties.field === 'label' && String(f.properties.label).includes('HLZ 주의 10.0°')));
  const line = feats.find(f => f.properties.field === 'line');
  assert.equal(line?.geometry.type, 'LineString');
  const coords = (line!.geometry as { coordinates: [number, number][] }).coordinates;
  // 진입선은 서쪽(꼬리)에서 동쪽(머리)으로 — 경도가 증가한다
  assert.ok(coords[0][0] < coords[1][0]);
  const flat = analyzeHlzElevations(O, new Array(13).fill(100));
  assert.equal(hlzOverlayFeatures(flat).some(f => f.properties.field === 'line'), false);
});

// ── Bloodhound 추적 ──────────────────────────────────────────────────────────

test('정지 표적: 방위·Mil·거리(m/km/NM), 접근속도 0·ETA 없음', () => {
  const north = movePoint(O, 0, 1000);
  const info = computeBloodhound(O, north);
  near(info.bearingDeg, 0, 0.05);
  assert.equal(info.mil, 0);
  near(info.distanceM, 1000, 0.5);
  near(info.distanceKm, 1, 0.001);
  near(info.distanceNm, 1000 / 1852, 0.001);
  near(info.closingMps, 0, 1e-9);
  assert.equal(info.etaS, null);
  assert.equal(info.etaText, '—');
  assert.ok(info.bearingText.includes('000°') && info.bearingText.includes('/ 0000mil'));
  assert.ok(info.distanceText.includes('1.00km') && info.distanceText.includes('0.54NM'));
});

test('동쪽 500m 표적: 방위 090° / 1600mil, 거리 표기는 m와 NM를 함께 쓴다', () => {
  const east = movePoint(O, 90, 500);
  const info = computeBloodhound(O, east);
  near(info.bearingDeg, 90, 0.1);
  assert.equal(info.mil, degToMil(info.bearingDeg));
  assert.equal(info.mil, 1600);
  assert.ok(info.bearingText.startsWith('090°'));
  assert.ok(info.distanceText.includes('500m') && info.distanceText.includes('0.27NM'));
});

test('접근속도와 ETA: 표적이 다가오면 closing>0·ETA, 멀어지면 음수·ETA 없음', () => {
  const north = movePoint(O, 0, 1000);
  const inb = computeBloodhound(O, north, { targetSpeedKn: 10, targetHeadingDeg: 180 }); // 남쪽(내 쪽)으로 10kn
  near(inb.closingMps, 10 * KN_TO_MPS, 0.01);
  near(inb.closingKn, 10, 0.01);
  near(inb.etaS!, 1000 / (10 * KN_TO_MPS), 0.2);
  assert.ok(inb.etaText.endsWith('초') || inb.etaText.includes('분'));
  assert.ok(bloodhoundText('표적A', inb).includes('ETA'));

  const out = computeBloodhound(O, north, { targetSpeedKn: 10, targetHeadingDeg: 0 });
  near(out.closingMps, -10 * KN_TO_MPS, 0.01);
  assert.equal(out.etaS, null);
  assert.ok(bloodhoundText('표적A', out).includes('멀어지는 중'));

  const cross = computeBloodhound(O, north, { targetSpeedKn: 10, targetHeadingDeg: 90 });
  near(cross.closingMps, 0, 0.01);
  assert.equal(cross.etaS, null);
});

test('내가 표적 쪽으로 움직이면 정지 표적도 접근속도가 생긴다', () => {
  const north = movePoint(O, 0, 1000);
  const info = computeBloodhound(O, north, { selfSpeedKn: 12, selfHeadingDeg: 0 });
  near(info.closingMps, 12 * KN_TO_MPS, 0.01);
  near(info.etaS!, 1000 / (12 * KN_TO_MPS), 0.2);
  // 반대로 멀어지면 ETA 없음
  const away = computeBloodhound(O, north, { selfSpeedKn: 12, selfHeadingDeg: 180 });
  near(away.closingMps, -12 * KN_TO_MPS, 0.01);
  assert.equal(away.etaS, null);
});

test('fmtEta 표기: 초·분·시간', () => {
  assert.equal(fmtEta(null), '—');
  assert.equal(fmtEta(45), '45초');
  assert.equal(fmtEta(125), '2분 05초');
  assert.equal(fmtEta(3600), '1시간 00분');
  assert.equal(fmtEta(3720), '1시간 02분');
});

test('bloodhoundOverlay 는 점선 추적선·대상 점·방위/거리/ETA 라벨을 만든다', () => {
  const to = movePoint(O, 45, 2000);
  const info = computeBloodhound(O, to, { targetSpeedKn: 8, targetHeadingDeg: 225 });
  const feats = bloodhoundOverlay(O, to, info);
  const line = feats.find(f => f.properties.field === 'line')!;
  assert.equal(line.properties.dash, true);
  assert.deepEqual((line.geometry as { coordinates: number[][] }).coordinates, [[O.lon, O.lat], [to.lon, to.lat]]);
  assert.ok(feats.some(f => f.properties.field === 'pt'));
  const label = feats.find(f => f.properties.field === 'label')!;
  assert.ok(String(label.properties.label).includes('BH 045°'));
  assert.ok(String(label.properties.label).includes('2.00km'));
  assert.ok(String(label.properties.label).includes('ETA'));
});

// ── Geofence 경계 감시 ───────────────────────────────────────────────────────

const circleRule = (id: string, mode: GeofenceRule['mode'], sound = true): GeofenceRule => ({
  id, label: id, mode, shape: { kind: 'circle', center: O, radiusM: 500 }, sound, enabled: true,
});
const enemyTrack = (key: string, p: { lat: number; lon: number }): GeofenceTrack => ({ key, label: `적 ${key}`, lat: p.lat, lon: p.lon, group: 'enemy' });
const friendlyTrack = (key: string, p: { lat: number; lon: number }): GeofenceTrack => ({ key, label: `팀원 ${key}`, lat: p.lat, lon: p.lon, group: 'friendly' });

test('원형·다각형 경계 포함 판정', () => {
  const inside = movePoint(O, 90, 100);
  const outside = movePoint(O, 90, 600);
  const circle = { kind: 'circle' as const, center: O, radiusM: 500 };
  assert.equal(geofenceContains(circle, inside), true);
  assert.equal(geofenceContains(circle, outside), false);
  const ring: [number, number][] = [[126.99, 37.49], [127.01, 37.49], [127.01, 37.51], [126.99, 37.51]];
  assert.equal(geofenceContains({ kind: 'polygon', ring }, O), true);
  assert.equal(geofenceContains({ kind: 'polygon', ring }, { lat: 37.52, lon: 127.0 }), false);
  assert.equal(pointInRing(127.0, 37.5, ring), true);
  assert.equal(pointInRing(127.02, 37.5, ring), false);
  const cring = geofenceCircleRing(O, 500, 16);
  assert.equal(cring[0][0], cring[cring.length - 1][0]);
  assert.equal(geofenceContains({ kind: 'polygon', ring: cring }, inside), true);
  assert.equal(geofenceContains({ kind: 'polygon', ring: cring }, outside), false);
});

test('shapeFromAreaObject · buildGeofenceRules: 원형/다각형 구역과 로컬 규칙을 읽는다', () => {
  const circleObj = { id: 'a1', kind: 'area', data: { label: '기지 경계', circle: { c: [127.0, 37.5], r: 500 }, geom: { type: 'Polygon', coordinates: [[[127, 37.5]]] } } };
  const polyObj = { id: 'a2', kind: 'area', data: { geom: { type: 'Polygon', coordinates: [[[126.99, 37.49], [127.01, 37.49], [127.01, 37.51]]] } } };
  const lineObj = { id: 'l1', kind: 'line', data: { geom: { type: 'LineString', coordinates: [[127, 37.5], [127.1, 37.5]] } } };
  assert.deepEqual(shapeFromAreaObject(circleObj), { kind: 'circle', center: { lat: 37.5, lon: 127.0 }, radiusM: 500 });
  assert.equal(shapeFromAreaObject(polyObj)?.kind, 'polygon');
  assert.equal(shapeFromAreaObject(lineObj), null);

  const rules = buildGeofenceRules([circleObj, polyObj, lineObj], {
    a1: { mode: 'enemy-enter', sound: false },
    a2: { mode: 'friendly-exit' },
  });
  assert.equal(rules.length, 2);
  assert.equal(rules[0].mode, 'enemy-enter');
  assert.equal(rules[0].label, '기지 경계');
  assert.equal(rules[0].sound, false);
  assert.equal(rules[1].mode, 'friendly-exit');
  assert.equal(rules[1].sound, true);

  // 로컬 규칙이 없으면 구역 data.geofenceMode 를 쓰고, local mode=null 이면 끈다
  const shared = { ...polyObj, data: { ...polyObj.data, geofenceMode: 'enemy-enter' } };
  assert.equal(buildGeofenceRules([shared])[0].mode, 'enemy-enter');
  assert.equal(buildGeofenceRules([shared], { a2: { mode: null } }).length, 0);
  assert.equal(buildGeofenceRules([circleObj]).length, 0);
});

test('적 진입 감시: 밖→안 전이에서만 1회 경보, 안에 머무는 동안 반복 없음, 나갔다 다시 들어오면 재경보', () => {
  const rule = circleRule('r1', 'enemy-enter');
  const inside = movePoint(O, 45, 200);
  const outside = movePoint(O, 45, 900);
  const tr = enemyTrack('t:1', outside);
  let res = evaluateGeofences([rule], [tr], {}, 1000);
  assert.equal(res.events.length, 0);
  assert.equal(res.next['r1|t:1'], false);

  // 진입
  res = evaluateGeofences([rule], [enemyTrack('t:1', inside)], res.next, 2000);
  assert.equal(res.events.length, 1);
  assert.equal(res.events[0].transition, 'enter');
  assert.equal(res.events[0].ruleId, 'r1');
  assert.equal(res.events[0].entityKey, 't:1');
  assert.ok(res.events[0].message.includes('경계 침입'));
  assert.ok(res.events[0].message.includes('r1'));
  assert.equal(res.events[0].sound, true);
  assert.equal(res.next['r1|t:1'], true);

  // 계속 안에 있음 → 중복 경보 없음
  res = evaluateGeofences([rule], [enemyTrack('t:1', inside)], res.next, 3000);
  assert.equal(res.events.length, 0);

  // 나감 → 경보 없음, 상태 해제
  res = evaluateGeofences([rule], [enemyTrack('t:1', outside)], res.next, 4000);
  assert.equal(res.events.length, 0);
  assert.equal(res.next['r1|t:1'], false);

  // 다시 진입 → 다시 1회 경보
  res = evaluateGeofences([rule], [enemyTrack('t:1', inside)], res.next, 5000);
  assert.equal(res.events.length, 1);
  assert.equal(res.events[0].transition, 'enter');
});

test('적 진입 감시: 규칙을 처음 켰을 때 이미 안에 있는 적은 1회 경보한다', () => {
  const rule = circleRule('r1', 'enemy-enter', false);
  const inside = movePoint(O, 180, 100);
  const res = evaluateGeofences([rule], [enemyTrack('t:9', inside)], {}, 1000);
  assert.equal(res.events.length, 1);
  assert.equal(res.events[0].sound, false);
  const again = evaluateGeofences([rule], [enemyTrack('t:9', inside)], res.next, 2000);
  assert.equal(again.events.length, 0);
});

test('아군 이탈 감시: 안→밖 이탈에서만 1회, 처음 본 팀원은 조용히 등록(밖에 있어도 경보 없음)', () => {
  const rule = circleRule('r2', 'friendly-exit');
  const inside = movePoint(O, 270, 200);
  const outside = movePoint(O, 270, 900);

  // 처음부터 밖에 있던 팀원: 경보 없이 밖(false)으로 등록
  let res = evaluateGeofences([rule], [friendlyTrack('f:a', outside)], {}, 1000);
  assert.equal(res.events.length, 0);
  assert.equal(res.next['r2|f:a'], false);
  // 들어와도(이탈 감시는) 경보 없음
  res = evaluateGeofences([rule], [friendlyTrack('f:a', inside)], res.next, 2000);
  assert.equal(res.events.length, 0);
  assert.equal(res.next['r2|f:a'], true);

  // 처음부터 안에 있던 팀원: 조용히 등록 후 나가면 경보
  let res2 = evaluateGeofences([rule], [friendlyTrack('f:b', inside)], {}, 3000);
  assert.equal(res2.events.length, 0);
  assert.equal(res2.next['r2|f:b'], true);
  res2 = evaluateGeofences([rule], [friendlyTrack('f:b', outside)], res2.next, 4000);
  assert.equal(res2.events.length, 1);
  assert.equal(res2.events[0].transition, 'exit');
  assert.equal(res2.events[0].group, 'friendly');
  assert.ok(res2.events[0].message.includes('경계 이탈'));
  assert.ok(res2.events[0].message.includes('f:b'));
  assert.equal(res2.next['r2|f:b'], false);
  // 계속 밖에 있어도 반복 경보 없음
  res2 = evaluateGeofences([rule], [friendlyTrack('f:b', outside)], res2.next, 5000);
  assert.equal(res2.events.length, 0);
});

test('서로 다른 그룹은 무시하고, 꺼진 규칙은 건너뛰며, 사라진 규칙 상태는 버린다', () => {
  const enter = circleRule('en', 'enemy-enter');
  const exit = circleRule('ex', 'friendly-exit');
  const inside = movePoint(O, 0, 100);
  const tracks = [enemyTrack('t:1', inside), friendlyTrack('f:1', inside)];
  const res = evaluateGeofences([enter, exit], tracks, {}, 1000);
  assert.equal(res.events.length, 1); // 적 진입만
  assert.equal(res.events[0].ruleId, 'en');
  assert.equal(res.next['en|t:1'], true);
  assert.equal(res.next['en|f:1'], undefined); // 아군은 적 진입 감시 대상 아님
  assert.equal(res.next['ex|f:1'], true);
  assert.equal(res.next['ex|t:1'], undefined);

  const off = { ...enter, enabled: false };
  const resOff = evaluateGeofences([off], [enemyTrack('t:1', inside)], res.next, 2000);
  assert.equal(resOff.events.length, 0);
  // 꺼진 규칙 키(en|t:1)는 규칙이 남아 있으므로 이어 간다
  assert.equal(resOff.next['en|t:1'], true);
  // 없어진 규칙(ex)의 상태는 정리된다
  assert.equal(resOff.next['ex|f:1'], undefined);
});

test('geofenceOverlayFeatures: 감시 경계 고리·라벨, 최근 경보 규칙은 흰색·ALERT', () => {
  const rule = circleRule('r1', 'enemy-enter');
  const feats = geofenceOverlayFeatures([rule]);
  const area = feats.find(f => f.properties.field === 'area')!;
  assert.equal(area.geometry.type, 'Polygon');
  assert.equal(area.properties.color, '#ff4040');
  assert.equal(area.properties.dash, true);
  const label = feats.find(f => f.properties.field === 'label')!;
  assert.ok(String(label.properties.label).includes('적/표적 진입 감시'));
  const hot = geofenceOverlayFeatures([rule], ['r1']);
  assert.equal(hot.find(f => f.properties.field === 'area')!.properties.color, '#ffffff');
  assert.equal(hot.find(f => f.properties.field === 'area')!.properties.width, 4);
  assert.ok(String(hot.find(f => f.properties.field === 'label')!.properties.label).includes('ALERT'));
});

test('hlzMove 와 movePoint 는 같은 측지 계산을 쓴다', () => {
  const a = movePoint(O, 135, 1234);
  const b = hlzMove(O, 135, 1234);
  near(a.lat, b.lat, 1e-9);
  near(a.lon, b.lon, 1e-9);
});
