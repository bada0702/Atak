import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WEAPONS, ballisticSolution, bearingDeg, computeFirePicture, computeFireSolution, computeGuidance, computeShift,
  coordText, dangerCloseCheck, degToMil, distanceM, evaluatePathSafety, evaluatePointSafety, makeFireState, milToDeg,
  movePoint, zoneConflicts, zonesFromObjects, type FireState, type Friendly, type FsZone,
} from '../src/features/fireSupport.ts';
import {
  DEM_MAX_ZOOM, analyzeLineOfSight, createDemSampler, demTileUrl, distanceM as losDistanceM, fallbackProfile,
  profileNormalized, sampleElevations, sampleLine, terrariumElevation, tileFraction,
} from '../src/map/los.ts';

const near = (a: number, b: number, eps: number, msg?: string) =>
  assert.ok(Math.abs(a - b) <= eps, `${msg || ''} expected ${a} ≈ ${b} (±${eps})`);

const O = { lat: 37.5, lon: 127.0 };

// ── 기본 측지 · NATO Mil ─────────────────────────────────────────────────────

test('NATO 6400 mil conversion wraps and round-trips', () => {
  assert.equal(degToMil(0), 0);
  assert.equal(degToMil(45), 800);
  assert.equal(degToMil(90), 1600);
  assert.equal(degToMil(180), 3200);
  assert.equal(degToMil(270), 4800);
  assert.equal(degToMil(360), 0);
  assert.equal(degToMil(359.99), 0); // 6400 → 0
  assert.equal(degToMil(-90), 4800);
  near(milToDeg(1600), 90, 1e-9);
  near(milToDeg(3200), 180, 1e-9);
  for (const d of [12.3, 77.7, 135.5, 250.25, 359.1]) {
    near(milToDeg(degToMil(d)), d, 360 / 6400 / 2 + 1e-9);
  }
});

test('bearing and distance agree with geodesic movePoint', () => {
  const north = movePoint(O, 0, 1000);
  near(losDistanceM(O, north), 1000, 0.5);
  near(bearingDeg(O, north), 0, 0.05);
  const east = movePoint(O, 90, 2500);
  near(losDistanceM(O, east), 2500, 1);
  near(bearingDeg(O, east), 90, 0.1);
  const back = movePoint(O, 90, -500);
  near(bearingDeg(O, back), 270, 0.1);
});

// ── 간이 탄도 · 화력요청(CFF) ────────────────────────────────────────────────

test('ballistic solution: 45° at max range, low/high branches, effect of target height', () => {
  const max = 4000;
  const atMax = ballisticSolution(max, 0, max);
  assert.equal(atMax.valid, true);
  near(atMax.lowAngleDeg!, 45, 0.05);
  near(atMax.highAngleDeg!, 45, 0.05);
  near(atMax.lowTofS!, 4000 / (Math.sqrt(9.80665 * max) * Math.cos(Math.PI / 4)), 0.05);

  const half = ballisticSolution(2000, 0, max);
  assert.equal(half.valid, true);
  near(half.lowAngleDeg!, 15, 0.1);
  near(half.highAngleDeg!, 75, 0.1);
  assert.ok(half.lowAngleDeg! < half.highAngleDeg!);
  assert.ok(half.lowTofS! < half.highTofS!);

  // 표적이 위(+500m)에 있으면 같은 수평거리라도 탄도 해가 없을 수 있다
  assert.equal(ballisticSolution(max, 500, max).valid, false);
  assert.equal(ballisticSolution(max, -500, max).valid, true);
});

test('fire solution Bearing/Mil/Range/Δh/TOF and weapon presets', () => {
  const target = movePoint(O, 45, 3000);
  const sol = computeFireSolution(O, target, { weaponId: 'mortar81', originElevM: 20, targetElevM: 120 });
  near(sol.bearingDeg, 45, 0.2);
  near(sol.rangeM, 3000, 2);
  assert.equal(sol.mil, degToMil(sol.bearingDeg));
  assert.ok(Math.abs(sol.mil - 800) <= 2);
  assert.equal(sol.deltaH, 100);
  assert.equal(sol.dangerCloseM, 300);
  assert.equal(sol.inRange, true);
  assert.ok(sol.angleDeg! > 0 && sol.angleDeg! < 45);
  assert.ok(sol.tofS! > 0);

  const noElev = computeFireSolution(O, target, { weaponId: 'mortar81' });
  assert.equal(noElev.deltaH, null);
  assert.ok(noElev.tofS! > 0);

  const arty = computeFireSolution(O, movePoint(O, 90, 5000), { weaponId: 'how155' });
  assert.equal(arty.dangerCloseM, 600);
  assert.ok(WEAPONS.find(w => w.id === 'mortar81')!.dangerCloseM === 300);
  assert.equal(computeFireSolution(O, target, { weaponId: 'mortar81', dangerCloseM: 450 }).dangerCloseM, 450);

  // 유효사거리 밖 (81mm 최대 4km)
  const far = computeFireSolution(O, movePoint(O, 0, 5000), { weaponId: 'mortar81' });
  assert.equal(far.inRange, false);
});

// ── 수정사격 (Shift) ─────────────────────────────────────────────────────────

test('shift from known point uses firing azimuth for right/add corrections', () => {
  const origin = O;
  const known = movePoint(origin, 90, 2000); // 발사선 방위각 90° (동쪽)
  const shift = { rightM: 100, addM: 200, upM: 5 };
  const res = computeShift(origin, known, shift);

  near(res.baseAzimuthDeg, 90, 0.05);
  near(res.offsetM, Math.hypot(200, 100), 1e-9);
  near(losDistanceM(known, res.impact), Math.hypot(200, 100), 1);
  // 오른쪽(우)은 발사선(동)에서 시계방향 → 남쪽. 원(+)은 동쪽으로 200m
  const north = (res.impact.lat - known.lat) * 111_195;
  const east = (res.impact.lon - known.lon) * Math.cos(known.lat * Math.PI / 180) * 111_195;
  assert.ok(east > 190 && east < 210, `east ${east}`);
  assert.ok(north < -90 && north > -110, `north ${north}`);
  near(bearingDeg(known, res.impact), 90 + Math.atan2(100, 200) * 180 / Math.PI, 0.5);
  near(res.rangeFromOriginM!, Math.hypot(2200, 100), 4);
  near(res.rangeChangeM!, Math.hypot(2200, 100) - 2000, 4);
  assert.equal(res.upM, 5);
});

test('left/drop shifts move the opposite way and work without an origin', () => {
  const known = movePoint(O, 30, 1500);
  const res = computeShift(O, known, { rightM: -50, addM: -100, upM: -2 });
  const base = bearingDeg(O, known);
  // 왼쪽(좌) = 발사선 반시계방향, 근(-) = 발사선 반대
  const plane = computeShift(null, known, { rightM: 0, addM: 0, upM: 0 });
  assert.equal(plane.baseAzimuthDeg, 0);
  assert.equal(plane.rangeFromOriginM, null);
  assert.deepEqual(plane.impact, known);
  const pureAdd = computeShift(O, known, { rightM: 0, addM: -100, upM: 0 });
  near(bearingDeg(known, pureAdd.impact), (base + 180) % 360, 0.5);
  near(losDistanceM(known, pureAdd.impact), 100, 0.5);
  // 좌우 대칭은 발사선 양옆으로 같은 거리
  const plus = computeShift(O, known, { rightM: 50, addM: 0, upM: 0 });
  const minus = computeShift(O, known, { rightM: -50, addM: 0, upM: 0 });
  near(bearingDeg(known, plus.impact), (base + 90) % 360, 0.5);
  near(bearingDeg(known, minus.impact), (base + 270) % 360, 0.5);
  near(losDistanceM(known, res.impact), Math.hypot(50, 100), 1);
});

// ── Danger Close · NFA / RFA ────────────────────────────────────────────────

const friendlyAt = (label: string, lat: number, lon: number): Friendly => ({ id: label, label, lat, lon });

test('danger close checks friendly distance against the radius', () => {
  const friend = friendlyAt('1분대', O.lat, O.lon);
  const p250 = movePoint(O, 0, 250);
  const inner = dangerCloseCheck(p250, [friend], 300);
  assert.equal(inner.danger, true);
  assert.equal(inner.hits.length, 1);
  near(inner.nearest!.distanceM, 250, 2);
  assert.equal(inner.nearest!.inside, true);

  const outer = dangerCloseCheck(p250, [friend], 200);
  assert.equal(outer.danger, false);
  assert.equal(outer.hits.length, 0);
  assert.ok(outer.nearest !== null);
  assert.equal(dangerCloseCheck(p250, [], 300).nearest, null);
});

test('NFA/RFA zones are read from shared area objects and point conflicts warn correctly', () => {
  const nfaCenter = O;
  const rfaCenter = { lat: O.lat + 0.02, lon: O.lon + 0.02 };
  const sq = 0.002;
  const ring: [number, number][] = [
    [rfaCenter.lon - sq, rfaCenter.lat - sq], [rfaCenter.lon + sq, rfaCenter.lat - sq],
    [rfaCenter.lon + sq, rfaCenter.lat + sq], [rfaCenter.lon - sq, rfaCenter.lat + sq],
    [rfaCenter.lon - sq, rfaCenter.lat - sq],
  ];
  const objects = [
    { id: 'z1', kind: 'area', data: { fsZone: 'nfa', label: '기지 사격금지', circle: { c: [nfaCenter.lon, nfaCenter.lat], r: 500 } } },
    { id: 'z2', kind: 'area', data: { icon: 'rfa', label: '화력제한', geom: { type: 'Polygon', coordinates: [ring] } } },
    { id: 'z3', kind: 'area', data: { icon: 'obj', label: '목표지역', circle: { c: [127.1, 37.6], r: 300 } } },
    { id: 'm1', kind: 'marker', data: { fsZone: 'nfa' } },
  ];
  const zones = zonesFromObjects(objects);
  assert.equal(zones.length, 2);
  assert.equal(zones[0].type, 'nfa');
  assert.equal(zones[1].type, 'rfa');

  assert.equal(zoneConflicts(nfaCenter, zones).length, 1);
  assert.equal(zoneConflicts(nfaCenter, zones)[0].type, 'nfa');
  const outside = movePoint(nfaCenter, 90, 600); // 반경 500원 밖으로 100m
  assert.equal(zoneConflicts(outside, zones).length, 0);
  const nearEdge = zoneConflicts(outside, zones, 150);
  assert.equal(nearEdge.length, 1);
  near(nearEdge[0].distanceM, 100, 3);

  // 폴리곤(RFA) 내부
  assert.equal(pointInPolygon(rfaCenter, ring), true);
  assert.equal(zoneConflicts(rfaCenter, zones).length, 1);
  assert.equal(zoneConflicts(rfaCenter, zones)[0].type, 'rfa');

  const friend = friendlyAt('지원팀', rfaCenter.lat, rfaCenter.lon);
  const wNfa = evaluatePointSafety(nfaCenter, { friendlies: [friendlyAt('내 위치', 37.4, 127.0)], dangerCloseM: 300, zones, whatLabel: '탄착점' });
  assert.ok(wNfa.some(w => w.code === 'nfa' && w.level === 'danger'));
  const wRfa = evaluatePointSafety(rfaCenter, { friendlies: [friend], dangerCloseM: 300, zones, whatLabel: '탄착점' });
  assert.ok(wRfa.some(w => w.code === 'rfa' && w.level === 'caution'));
  assert.ok(wRfa.some(w => w.code === 'danger-close' && w.level === 'danger'));
  // 심각한 경고가 먼저
  assert.equal(wRfa[0].level, 'danger');
});

function pointInPolygon(p: { lat: number; lon: number }, ring: [number, number][]): boolean {
  return zoneConflicts(p, [{ id: 'x', type: 'nfa', kind: 'polygon', ring }]).length > 0;
}

test('path safety detects NFA crossing and friendly danger-close but ignores the launch point itself', () => {
  const launch = O;
  const zones: FsZone[] = [{ id: 'nfa1', type: 'nfa', label: '통과금지', kind: 'circle', center: movePoint(O, 90, 1500), radiusM: 300 }];
  const friend = friendlyAt('2분대', movePoint(O, 90, 2000).lat, movePoint(O, 90, 2000).lon);
  const path = [launch, movePoint(O, 90, 3000)];
  const w = evaluatePathSafety(path, {
    friendlies: [friendlyAt('발사팀', launch.lat, launch.lon), friend], dangerCloseM: 300, zones, whatLabel: '유도 경로',
    excludeNear: launch, excludeM: 300,
  });
  assert.ok(w.some(x => x.code === 'nfa' && x.level === 'danger'));
  assert.ok(w.some(x => x.code === 'danger-close' && x.text.includes('2분대')));
  assert.ok(!w.some(x => x.code === 'danger-close' && x.text.includes('발사팀')));

  // NFA를 지나지 않는 경로 + 발사점 아군만 있으면 경고 없음
  const clearPath = [launch, movePoint(O, 270, 3000)];
  const clear = evaluatePathSafety(clearPath, {
    friendlies: [friendlyAt('발사팀', launch.lat, launch.lon)], dangerCloseM: 300, zones,
    excludeNear: launch, excludeM: 300,
  });
  assert.equal(clear.length, 0);
});

// ── 미사일 유도 (IP/Waypoint/Lead) ───────────────────────────────────────────

test('guidance static target: legs, total time, FAH', () => {
  const launch = O;
  const wp = movePoint(launch, 45, 1000);
  const target = { ...movePoint(launch, 90, 3000), label: '표적' };
  const g = computeGuidance({ launch, waypoints: [wp], target, missileSpeedMps: 300 });
  assert.ok(g);
  assert.equal(g.targetMoving, false);
  assert.equal(g.converged, true);
  assert.deepEqual({ lat: g.lead.lat, lon: g.lead.lon }, { lat: target.lat, lon: target.lon });
  assert.equal(g.legs.length, 2);
  near(g.legs[0].distanceM, 1000, 2);
  near(g.legs[0].bearingDeg, 45, 0.2);
  assert.equal(g.legs[0].mil, degToMil(g.legs[0].bearingDeg));
  near(g.legs[0].tofS, 1000 / 300, 0.01);
  near(g.totalM, 1000 + distanceM(wp, target), 3);
  near(g.totalTofS, g.totalM / 300, 0.01);
  near(g.fahDeg, bearingDeg(wp, target), 0.01);
  assert.equal(g.fahMil, degToMil(g.fahDeg));
  assert.equal(g.fahDeg, g.legs[1].bearingDeg);
  near(g.legs[1].cumulativeS, g.totalTofS, 1e-9);
});

test('guidance moving target computes a lead point where missile and target arrive together', () => {
  const launch = O;
  const target = { ...movePoint(launch, 90, 3000), speedKn: 40, headingDeg: 0 };
  const speed = 300;
  const g = computeGuidance({ launch, waypoints: [], target, missileSpeedMps: speed });
  assert.ok(g);
  assert.equal(g.targetMoving, true);
  assert.equal(g.converged, true);
  assert.ok(g.lead.lat > target.lat, 'target heading north → lead is north of the target');
  near(bearingDeg(target, g.lead), 0, 0.2);
  near(g.leadMovedM, 40 * 0.514444 * g.totalTofS, 2);
  // 유도탄 도달 거리 = 속도 × 시간
  near(distanceM(launch, g.lead), speed * g.totalTofS, 3);
  near(g.totalTofS, 10.02, 0.05);
  near(g.fahDeg, bearingDeg(launch, g.lead), 0.01);

  // waypoints 를 거치면 경로 길이가 늘어 그만큼 리드 포인트도 멀어진다
  const g2 = computeGuidance({ launch, waypoints: [movePoint(launch, 0, 1500)], target, missileSpeedMps: speed });
  assert.ok(g2 && g2.converged);
  assert.ok(g2.totalTofS > g.totalTofS);
  assert.ok(g2.leadMovedM > g.leadMovedM);
  near(distanceM(launch, movePoint(launch, 0, 1500)) + distanceM(movePoint(launch, 0, 1500), g2.lead), speed * g2.totalTofS, 4);
});

test('guidance rejects bad speed and flags non-convergence when the target outruns the missile', () => {
  const target = { ...movePoint(O, 90, 3000), speedKn: 40, headingDeg: 0 };
  assert.equal(computeGuidance({ launch: O, waypoints: [], target, missileSpeedMps: 0 }), null);
  const fastTarget = { ...movePoint(O, 90, 3000), speedKn: 900, headingDeg: 0 };
  const g = computeGuidance({ launch: O, waypoints: [], target: fastTarget, missileSpeedMps: 300 });
  assert.ok(g);
  assert.equal(g.converged, false);
});

// ── 화력 세션 상태 · 오버레이 ────────────────────────────────────────────────

test('computeFirePicture builds CFF overlay and warnings from context', () => {
  const target = { ...movePoint(O, 45, 3000), label: '목표' };
  const state = makeFireState('cff', { self: O, target });
  const friend = friendlyAt('아군 분대', target.lat, target.lon);
  const base = computeFirePicture(state, {
    friendlies: [friendlyAt('내 위치', O.lat, O.lon)],
    zones: [],
    elev: { originM: 20, targetM: 120 },
    mgrs: p => `MGRS ${p.lat.toFixed(2)},${p.lon.toFixed(2)}`,
  });
  assert.ok(base.solution);
  assert.equal(base.solution!.deltaH, 100);
  assert.equal(base.warnings.filter(w => w.level === 'danger').length, 0);
  const kinds = base.overlay.features.map(f => f.properties.fs);
  assert.ok(kinds.includes('line') && kinds.includes('area') && kinds.includes('pt') && kinds.includes('label'));
  // Danger Close 원(area) 반경이 위험반경과 같다
  const circle = base.overlay.features.find(f => f.properties.fs === 'area');
  assert.ok(circle && circle.geometry.type === 'Polygon');
  const ring = circle!.geometry.type === 'Polygon' ? circle!.geometry.coordinates[0] : [];
  near(distanceM(target, { lat: ring[0][1], lon: ring[0][0] }), 300, 1);

  const danger = computeFirePicture(state, { friendlies: [friend], zones: [], elev: { originM: 20, targetM: 120 } });
  assert.ok(danger.warnings.some(w => w.code === 'danger-close' && w.level === 'danger'));

  // DEM 없음 안내
  const noDem = computeFirePicture(state, { friendlies: [], zones: [], elev: { originM: null, targetM: null } });
  assert.ok(noDem.warnings.some(w => w.code === 'dem-missing' && w.level === 'info'));
  assert.equal(noDem.solution!.deltaH, null);
});

test('computeFirePicture shift/guide/zone tabs update the overlay and safety checks', () => {
  const target = { ...movePoint(O, 90, 2000) };
  const shiftState: FireState = { ...makeFireState('shift', { self: O, target }), shift: { rightM: 50, addM: 100, upM: 0 } };
  const sh = computeFirePicture(shiftState, { friendlies: [], zones: [], mgrs: p => `${p.lat.toFixed(4)},${p.lon.toFixed(4)}` });
  assert.ok(sh.shift);
  near(sh.shift!.offsetM, Math.hypot(50, 100), 1e-9);
  assert.ok(sh.shiftSolution);
  assert.ok(sh.overlay.features.some(f => f.properties.fs === 'label' && String(f.properties.label).includes('수정 탄착')));

  const guideTarget = { ...movePoint(O, 90, 3000), speedKn: 20, headingDeg: 180 };
  const guideState: FireState = {
    ...makeFireState('guide', { self: O, target: guideTarget }),
    guide: { launch: O, waypoints: [movePoint(O, 45, 1000)], target: guideTarget, missileSpeedMps: 300 },
  };
  const gd = computeFirePicture(guideState, { friendlies: [], zones: [] });
  assert.ok(gd.guidance && gd.guidance.targetMoving);
  assert.ok(gd.overlay.features.some(f => f.properties.fs === 'label' && String(f.properties.label).includes('FAH')));
  assert.ok(gd.overlay.features.some(f => f.properties.fs === 'line'));

  const zoneState: FireState = { ...makeFireState('zone', { self: O, target }), zone: { type: 'rfa', center: O, radiusM: 400, label: '항구' } };
  const zn = computeFirePicture(zoneState, { friendlies: [], zones: [] });
  const area = zn.overlay.features.find(f => f.properties.fs === 'area');
  assert.equal(area?.properties.color, '#ffb020');
  assert.ok(zn.overlay.features.some(f => f.properties.fs === 'label' && String(f.properties.label).includes('RFA')));
});

// ── DEM 디코딩 · LOS 차폐 판정 ────────────────────────────────────────────────

test('terrarium decoding and Web Mercator tile fractions', () => {
  assert.equal(terrariumElevation(128, 0, 0), 0);
  assert.equal(terrariumElevation(128, 100, 128), 100.5);
  // −10m: (−10 + 32768) * 256 = 0x7FF600 → R 127, G 246, B 0
  assert.equal(terrariumElevation(127, 246, 0), -10);
  assert.equal(terrariumElevation(255, 255, 255), 32768 - 0.00390625);

  const f0 = tileFraction(0, 0, 1);
  assert.deepEqual(f0, { x: 1, y: 1 });
  const f1 = tileFraction(0, 0, 0);
  assert.deepEqual(f1, { x: 0.5, y: 0.5 });
  const seoul = tileFraction(127.0, 37.5, 12);
  assert.ok(seoul.x > 0 && seoul.x < 2 ** 12 && seoul.y > 0 && seoul.y < 2 ** 12);
  assert.ok(demTileUrl('https://h', 12, 3, 4) === 'https://h/tiles/dem/12/3/4?v=3');
  assert.equal(DEM_MAX_ZOOM, 12);
});

test('sampleLine evenly samples geodesic including both endpoints', () => {
  const from = O;
  const to = movePoint(O, 60, 4000);
  const line = sampleLine(from, to, 8);
  assert.equal(line.length, 9);
  assert.equal(line[0].lat, from.lat);
  assert.equal(line[0].lon, from.lon);
  near(line[8].lat, to.lat, 1e-9);
  near(line[8].lon, to.lon, 1e-9);
  assert.equal(line[0].distM, 0);
  near(line[8].distM, 4000, 2);
  near(line[4].distM, 2000, 2);
  near(line[4].lat, movePoint(O, 60, 2000).lat, 1e-4);
});

test('LOS: flat terrain is visible, a mid-ridge blocks the target and far samples behind it', () => {
  const from = O;
  const to = movePoint(O, 90, 2000);
  const n = 20;
  const flat = new Array(n + 1).fill(0);
  const pFlat = analyzeLineOfSight({ from, to, elevations: flat, segments: n, refractionK: null });
  assert.equal(pFlat.fallback, false);
  assert.equal(pFlat.visible, true);
  assert.equal(pFlat.ridge, null);
  assert.equal(pFlat.segments.length, n);
  assert.ok(pFlat.segments.every(s => s.visible));
  assert.equal(pFlat.samples.length, n + 1);
  near(pFlat.minElevM, 0, 1e-9);
  near(pFlat.maxElevM, 0, 1e-9);

  const ridge = flat.slice();
  ridge[10] = 120; // 1000m 지점 120m 능선
  const pRidge = analyzeLineOfSight({ from, to, elevations: ridge, segments: n, refractionK: null });
  assert.equal(pRidge.visible, false);
  assert.equal(pRidge.samples[10].visible, true);
  assert.ok(pRidge.samples.slice(11).every(s => !s.visible));
  assert.ok(pRidge.segments.slice(10).every(s => !s.visible));
  assert.ok(pRidge.segments.slice(0, 10).every(s => s.visible));
  assert.ok(pRidge.ridge);
  assert.equal(pRidge.ridge!.index, 10);
  near(pRidge.ridge!.elevM, 120, 1e-9);
  near(pRidge.ridge!.distM, 1000, 3);
  // 능선은 표적 시선(표적 2m)보다 약 118m 높다
  near(pRidge.ridge!.blockedM, 120 - (1.7 + 0.3 * 0.5), 0.2);

  // 표적이 능선보다 높으면(지상 250m + 표적 2m) 다시 보인다
  const high = ridge.slice();
  high[n] = 250;
  const pHigh = analyzeLineOfSight({ from, to, elevations: high, segments: n, refractionK: null });
  assert.equal(pHigh.visible, true);
  assert.ok(pHigh.ridge !== null);
  assert.ok(pHigh.ridge!.blockedM < 0);
});

test('LOS: Earth curvature hides distant flat terrain, and missing DEM falls back to flat', () => {
  const from = O;
  const to = movePoint(O, 90, 15_000);
  const n = 30;
  const flat = new Array(n + 1).fill(0);
  const curved = analyzeLineOfSight({ from, to, elevations: flat, segments: n }); // 기본 굴절 4/3
  assert.equal(curved.fallback, false);
  assert.equal(curved.visible, false);
  assert.ok(curved.samples.slice(-4).some(s => !s.visible));
  assert.ok(curved.ridge !== null);

  const flatEarth = analyzeLineOfSight({ from, to, elevations: flat, segments: n, refractionK: null });
  assert.equal(flatEarth.visible, true);

  const missing = new Array(n + 1).fill(null) as (number | null)[];
  missing[3] = 50;
  const fb = analyzeLineOfSight({ from, to, elevations: missing, segments: n });
  assert.equal(fb.fallback, true);
  assert.equal(fb.visible, true);
  assert.equal(fb.ridge, null);
  assert.ok(fb.segments.every(s => s.visible));
  assert.equal(fb.samples[0].elevM, 0); // 없는 고도는 0m 로 채운다
  assert.equal(fb.samples[3].elevM, 50);

  const fb2 = fallbackProfile(from, to, { segments: 12 });
  assert.equal(fb2.fallback, true);
  assert.equal(fb2.samples.length, 13);
});

test('profileNormalized maps elevation into 0..1 for the chart', () => {
  const from = O;
  const to = movePoint(O, 90, 1000);
  const elevs = new Array(11).fill(0);
  elevs[5] = 100;
  const p = analyzeLineOfSight({ from, to, elevations: elevs, segments: 10, refractionK: null });
  const norm = profileNormalized(p);
  assert.equal(norm.length, 11);
  near(norm[0].x, 0, 1e-9);
  near(norm[10].x, 1, 1e-9);
  near(norm[5].y, 1, 1e-9);
  near(norm[0].y, 0, 1e-9);
  assert.ok(norm.every(v => v.x >= 0 && v.x <= 1 && v.y >= 0 && v.y <= 1));
});

test('DEM sampler fetches tiles once, decodes elevation and falls back on failure', async () => {
  const tileElev = 100;
  const w = 8, h = 8;
  const data = new Uint8ClampedArray(w * h * 4);
  const enc = Math.round((tileElev + 32768) * 256);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = (enc >> 16) & 255;
    data[i * 4 + 1] = (enc >> 8) & 255;
    data[i * 4 + 2] = enc & 255;
    data[i * 4 + 3] = 255;
  }
  let calls = 0;
  const urls: string[] = [];
  const sampler = createDemSampler({
    origin: 'https://h', token: () => 'tok', zoom: 12,
    fetchImpl: async (url) => {
      calls++;
      urls.push(url);
      return { ok: true, blob: async () => new Blob([]) } as unknown as Response;
    },
    decode: async () => ({ width: w, height: h, data }),
  });
  const e = await sampler.elevationAt(O.lat, O.lon);
  assert.ok(e !== null);
  near(e!, 100, 0.05);
  assert.equal(calls, 1);
  assert.ok(urls[0].startsWith('https://h/tiles/dem/12/'));
  assert.ok(urls[0].endsWith('?v=3'));

  await sampler.elevationAt(O.lat + 0.0001, O.lon + 0.0001); // 같은 타일
  assert.equal(calls, 1);
  assert.equal(sampler.stats().hits, 1);

  const failSampler = createDemSampler({
    origin: 'https://h', token: 'tok',
    fetchImpl: async () => ({ ok: false, blob: async () => new Blob([]) } as unknown as Response),
  });
  assert.equal(await failSampler.elevationAt(O.lat, O.lon), null);
  assert.equal(failSampler.stats().failures, 1);

  // 표본 고도 배열: 실패한 타일이면 null 이 섞이고 analysis 는 폴백한다
  const elevs = await sampleElevations(O, movePoint(O, 90, 500), sampler, 10);
  assert.equal(elevs.length, 11);
  assert.ok(elevs.every(v => v !== null && Math.abs(v - 100) < 0.05));
  const bad = await sampleElevations(O, movePoint(O, 90, 500), failSampler, 10);
  assert.equal(bad.length, 11);
  assert.ok(bad.every(v => v === null));
  const profile = analyzeLineOfSight({ from: O, to: movePoint(O, 90, 500), elevations: bad, segments: 10 });
  assert.equal(profile.fallback, true);
});

test('coordText keeps 5 decimal places', () => {
  assert.equal(coordText({ lat: 37.5, lon: 127 }), '37.50000, 127.00000');
});
