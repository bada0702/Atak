/**
 * 육상 전투 화력지원 계산 — 포탄 탄착·화력요청(CFF), 수정사격(Shift), 미사일 유도(IP/Waypoint/Lead),
 * 화력지원협조선(NFA/RFA) · Danger Close 안전 판정, 지도 오버레이 피처 생성.
 *
 * 이 파일은 순수 계산만 담고 외부 모듈을 import 하지 않는다 (node --test 로 시험: app/tests/fireSupport.test.ts).
 * 각도는 진북 기준 도(°), 거리는 m, 고도는 m(해발), 방위각의 NATO Mil 은 6400 Mil 원(360° = 6400)을 쓴다.
 */

export interface LatLon { lat: number; lon: number }
export type LngLat = [number, number];

export const D2R = Math.PI / 180;
export const R2D = 180 / Math.PI;
const EARTH_R_M = 6371008.8;
export const GRAVITY = 9.80665;
export const NATO_MIL = 6400;

// ── 기본 측지 ────────────────────────────────────────────────────────────────

export function normalizeDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/** a → b 방위각 (진북 0°, 시계방향, 0~360) */
export function bearingDeg(a: LatLon, b: LatLon): number {
  const p1 = a.lat * D2R, p2 = b.lat * D2R, dl = (b.lon - a.lon) * D2R;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return normalizeDeg(Math.atan2(y, x) * R2D);
}

/** 두 점 사이 대권 거리 (m) */
export function distanceM(a: LatLon, b: LatLon): number {
  const dp = (b.lat - a.lat) * D2R;
  const dl = (b.lon - a.lon) * D2R;
  const s = Math.sin(dp / 2) ** 2 + Math.cos(a.lat * D2R) * Math.cos(b.lat * D2R) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_R_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** from 에서 방위각 bearing(°), 거리 meters(m) 만큼 간 지점. 음수 거리는 반대 방향이다. */
export function movePoint(from: LatLon, bearing: number, meters: number): LatLon {
  const d = meters / EARTH_R_M;
  const br = bearing * D2R;
  const p1 = from.lat * D2R;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(br));
  const l2 = from.lon * D2R + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return { lat: p2 * R2D, lon: ((l2 * R2D + 540) % 360) - 180 };
}

/** 도 → NATO 6400 Mil (0~6399) */
export function degToMil(deg: number): number {
  return Math.round(normalizeDeg(deg) * NATO_MIL / 360) % NATO_MIL;
}

/** NATO 6400 Mil → 도 (0~360) */
export function milToDeg(mil: number): number {
  return ((((mil % NATO_MIL) + NATO_MIL) % NATO_MIL) * 360) / NATO_MIL;
}

/** 좌표 문자열 (WGS84 십진도) */
export const coordText = (p: LatLon): string => `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;

// ── 포탄 탄도 · 화력요청(CFF) ────────────────────────────────────────────────

export type WeaponId = 'mortar60' | 'mortar81' | 'mortar120' | 'how105' | 'how155';

export interface WeaponSpec {
  id: WeaponId;
  ko: string;
  short: string;
  kind: 'mortar' | 'artillery';
  /** 유효사거리 (m) */
  minRangeM: number;
  maxRangeM: number;
  /** 기본 Danger Close 위험반경 (m): 박격포 300m · 야포 600m */
  dangerCloseM: number;
}

export const WEAPONS: WeaponSpec[] = [
  { id: 'mortar60', ko: '60mm 박격포', short: '60mm', kind: 'mortar', minRangeM: 50, maxRangeM: 3500, dangerCloseM: 300 },
  { id: 'mortar81', ko: '81mm 박격포', short: '81mm', kind: 'mortar', minRangeM: 80, maxRangeM: 4000, dangerCloseM: 300 },
  { id: 'mortar120', ko: '120mm 박격포', short: '120mm', kind: 'mortar', minRangeM: 200, maxRangeM: 7200, dangerCloseM: 300 },
  { id: 'how105', ko: '105mm 야포', short: '105mm', kind: 'artillery', minRangeM: 500, maxRangeM: 11500, dangerCloseM: 600 },
  { id: 'how155', ko: '155mm 야포', short: '155mm', kind: 'artillery', minRangeM: 1000, maxRangeM: 24000, dangerCloseM: 600 },
];

export const weaponById = (id: string): WeaponSpec => WEAPONS.find(w => w.id === id) || WEAPONS[1];

export interface BallisticSolution {
  valid: boolean;
  lowAngleDeg: number | null;
  highAngleDeg: number | null;
  lowTofS: number | null;
  highTofS: number | null;
}

/**
 * 간이 탄도 해 (진공 포물선 + 유효탄속). 유효탄속 v 는 진공 최대사거리가 제원 최대사거리와 같게 정한다(v²/g = maxRange).
 * 표적이 원점보다 deltaH 만큼 높으면(양수) 최대 수평사거리가 줄어든다.
 */
export function ballisticSolution(rangeM: number, deltaH: number, maxRangeM: number): BallisticSolution {
  const none: BallisticSolution = { valid: false, lowAngleDeg: null, highAngleDeg: null, lowTofS: null, highTofS: null };
  if (!(rangeM > 0) || !(maxRangeM > 0) || !Number.isFinite(deltaH)) return none;
  const discRaw = maxRangeM * maxRangeM - rangeM * rangeM - 2 * deltaH * maxRangeM;
  if (discRaw < -1e-9 * maxRangeM * maxRangeM) return none;
  const s = Math.sqrt(Math.max(0, discRaw));
  const v = Math.sqrt(GRAVITY * maxRangeM);
  const solve = (tan: number): { angleDeg: number; tofS: number } | null => {
    const angle = Math.atan(tan);
    const cos = Math.cos(angle);
    if (!(cos > 1e-9)) return null;
    const tofS = rangeM / (v * cos);
    if (!Number.isFinite(tofS) || tofS <= 0) return null;
    return { angleDeg: angle * R2D, tofS };
  };
  const low = solve((maxRangeM - s) / rangeM);
  const high = solve((maxRangeM + s) / rangeM);
  if (!low || !high) return none;
  return { valid: true, lowAngleDeg: low.angleDeg, highAngleDeg: high.angleDeg, lowTofS: low.tofS, highTofS: high.tofS };
}

export type FireMode = 'low' | 'high';

export interface FireSolution {
  weapon: WeaponSpec;
  bearingDeg: number;
  mil: number;
  rangeM: number;
  rangeKm: number;
  /** 표적고도 − 원점고도 (m). 고도 자료(DEM)가 없으면 null */
  deltaH: number | null;
  fireMode: FireMode;
  angleDeg: number | null;
  tofS: number | null;
  lowAngleDeg: number | null;
  highAngleDeg: number | null;
  lowTofS: number | null;
  highTofS: number | null;
  valid: boolean;
  /** 제원 유효사거리 안이고 탄도 해가 있다 */
  inRange: boolean;
  dangerCloseM: number;
}

export function computeFireSolution(origin: LatLon, target: LatLon, opts: {
  weaponId: WeaponId | string;
  originElevM?: number | null;
  targetElevM?: number | null;
  dangerCloseM?: number | null;
  fireMode?: FireMode;
}): FireSolution {
  const weapon = weaponById(opts.weaponId);
  const brg = bearingDeg(origin, target);
  const rangeM = distanceM(origin, target);
  const hasElev = typeof opts.originElevM === 'number' && Number.isFinite(opts.originElevM)
    && typeof opts.targetElevM === 'number' && Number.isFinite(opts.targetElevM);
  const deltaH = hasElev ? (opts.targetElevM as number) - (opts.originElevM as number) : null;
  const bal = ballisticSolution(rangeM, deltaH ?? 0, weapon.maxRangeM);
  const fireMode: FireMode = opts.fireMode === 'high' ? 'high' : 'low';
  const angleDeg = bal.valid ? (fireMode === 'high' ? bal.highAngleDeg : bal.lowAngleDeg) : null;
  const tofS = bal.valid ? (fireMode === 'high' ? bal.highTofS : bal.lowTofS) : null;
  const dangerCloseM = typeof opts.dangerCloseM === 'number' && opts.dangerCloseM > 0 ? opts.dangerCloseM : weapon.dangerCloseM;
  const inRange = bal.valid && rangeM >= weapon.minRangeM && rangeM <= weapon.maxRangeM;
  return {
    weapon, bearingDeg: brg, mil: degToMil(brg), rangeM, rangeKm: rangeM / 1000,
    deltaH, fireMode, angleDeg, tofS,
    lowAngleDeg: bal.lowAngleDeg, highAngleDeg: bal.highAngleDeg, lowTofS: bal.lowTofS, highTofS: bal.highTofS,
    valid: bal.valid, inRange, dangerCloseM,
  };
}

// ── 수정사격 (Shift from Known Point) ────────────────────────────────────────

export interface ShiftInput {
  /** 우(+) / 좌(−), m — 발사선 방위각 기준 직각 방향 */
  rightM: number;
  /** 원(+) / 근(−), m — 발사선 방위각 방향 (원 = 더 멀리) */
  addM: number;
  /** 상(+) / 하(−), m — 고도 보정 */
  upM: number;
}

export interface ShiftResult {
  impact: LatLon;
  baseAzimuthDeg: number;
  offsetM: number;
  upM: number;
  rangeFromOriginM: number | null;
  bearingFromOriginDeg: number | null;
  milFromOrigin: number | null;
  rangeChangeM: number | null;
}

/** 기준 탄착점(known)을 발사선 방위각 기준으로 우/원 이동한 새 탄착 좌표 (WGS84) */
export function shiftImpactPoint(known: LatLon, firingAzimuthDeg: number, shift: ShiftInput): LatLon {
  const p1 = movePoint(known, firingAzimuthDeg, shift.addM || 0);
  return movePoint(p1, firingAzimuthDeg + 90, shift.rightM || 0);
}

export function computeShift(origin: LatLon | null, known: LatLon, shift: ShiftInput): ShiftResult {
  const baseAzimuthDeg = origin ? bearingDeg(origin, known) : 0;
  const impact = shiftImpactPoint(known, baseAzimuthDeg, shift);
  const offsetM = Math.hypot(shift.rightM || 0, shift.addM || 0);
  const upM = shift.upM || 0;
  if (!origin) {
    return { impact, baseAzimuthDeg, offsetM, upM, rangeFromOriginM: null, bearingFromOriginDeg: null, milFromOrigin: null, rangeChangeM: null };
  }
  const oldRange = distanceM(origin, known);
  const newRange = distanceM(origin, impact);
  const brg = bearingDeg(origin, impact);
  return {
    impact, baseAzimuthDeg, offsetM, upM,
    rangeFromOriginM: newRange, bearingFromOriginDeg: brg, milFromOrigin: degToMil(brg), rangeChangeM: newRange - oldRange,
  };
}

// ── 화력지원협조선 (NFA / RFA) · Danger Close 안전 판정 ──────────────────────

export type ZoneType = 'nfa' | 'rfa';

export interface FsZone {
  id: string;
  type: ZoneType;
  label?: string;
  kind: 'circle' | 'polygon';
  center?: LatLon;
  radiusM?: number;
  /** [lon, lat] 목록 (닫힌 고리) */
  ring?: LngLat[];
}

/** 팀 공유 객체(area)에서 사격금지(NFA)·화력제한(RFA) 구역을 읽는다. icon 'nfa'/'rfa' 또는 data.fsZone 을 본다. */
export function zonesFromObjects(objects: { id: string; kind: string; data: Record<string, unknown> }[]): FsZone[] {
  const out: FsZone[] = [];
  for (const o of objects) {
    if (o.kind !== 'area' || !o.data || typeof o.data !== 'object') continue;
    const d = o.data;
    const fs = typeof d.fsZone === 'string' ? d.fsZone : '';
    const icon = typeof d.icon === 'string' ? d.icon : '';
    const type: ZoneType | null = fs === 'nfa' || icon === 'nfa' ? 'nfa' : fs === 'rfa' || icon === 'rfa' ? 'rfa' : null;
    if (!type) continue;
    const label = typeof d.label === 'string' && d.label ? d.label : (type === 'nfa' ? '사격금지구역' : '화력제한구역');
    const circ = d.circle as { c?: unknown; r?: unknown } | undefined;
    if (circ && Array.isArray(circ.c) && circ.c.length === 2 && typeof circ.r === 'number'
      && Number.isFinite(Number(circ.c[0])) && Number.isFinite(Number(circ.c[1])) && circ.r > 0) {
      out.push({ id: o.id, type, label, kind: 'circle', center: { lon: Number(circ.c[0]), lat: Number(circ.c[1]) }, radiusM: circ.r });
      continue;
    }
    const geom = d.geom as { type?: string; coordinates?: unknown } | undefined;
    if (geom && geom.type === 'Polygon' && Array.isArray(geom.coordinates)) {
      const ring = (geom.coordinates as unknown[])[0];
      if (Array.isArray(ring) && ring.length >= 3) out.push({ id: o.id, type, label, kind: 'polygon', ring: ring as LngLat[] });
    }
  }
  return out;
}

/** 구역 폴리곤 점 포함 판정 (광선 투사, [lon, lat]) */
export function pointInRing(lon: number, lat: number, ring: LngLat[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    const hit = ((yi > lat) !== (yj > lat)) && (lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi);
    if (hit) inside = !inside;
  }
  return inside;
}

function toLocalXY(p: LatLon, lat0: number): [number, number] {
  return [p.lon * D2R * EARTH_R_M * Math.cos(lat0 * D2R), p.lat * D2R * EARTH_R_M];
}

function distPointSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** 점에서 구역까지 거리 (m). 구역 안이면 0 */
export function distanceToZoneM(point: LatLon, zone: FsZone): number {
  if (zone.kind === 'circle' && zone.center && typeof zone.radiusM === 'number') {
    return Math.max(0, distanceM(point, zone.center) - zone.radiusM);
  }
  const ring = zone.ring;
  if (!ring || ring.length < 3) return Infinity;
  if (pointInRing(point.lon, point.lat, ring)) return 0;
  const lat0 = point.lat;
  const [px, py] = toLocalXY(point, lat0);
  let best = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    const [ax, ay] = toLocalXY({ lat: a[1], lon: a[0] }, lat0);
    const [bx, by] = toLocalXY({ lat: b[1], lon: b[0] }, lat0);
    best = Math.min(best, distPointSegment(px, py, ax, ay, bx, by));
  }
  return best;
}

export interface ZoneConflict { id: string; type: ZoneType; label?: string; inside: boolean; distanceM: number }

/** 점이 들어 있거나 bufferM 이내로 닿은 통제구역 */
export function zoneConflicts(point: LatLon, zones: FsZone[], bufferM = 0): ZoneConflict[] {
  const out: ZoneConflict[] = [];
  for (const z of zones) {
    const d = distanceToZoneM(point, z);
    if (d <= Math.max(0, bufferM)) out.push({ id: z.id, type: z.type, label: z.label, inside: d === 0, distanceM: d });
  }
  return out;
}

export interface Friendly { id?: string; label?: string; lat: number; lon: number }

export interface DangerCloseHit { friendly: Friendly; distanceM: number; inside: boolean }
export interface DangerCloseResult { danger: boolean; nearest: DangerCloseHit | null; hits: DangerCloseHit[] }

export function dangerCloseCheck(point: LatLon, friendlies: Friendly[], radiusM: number): DangerCloseResult {
  const r = Math.max(0, radiusM);
  const all = friendlies
    .map(f => ({ friendly: f, distanceM: distanceM(point, f), inside: distanceM(point, f) <= r }))
    .sort((a, b) => a.distanceM - b.distanceM);
  const hits = all.filter(h => h.inside);
  return { danger: hits.length > 0, nearest: all[0] || null, hits };
}

export type WarningLevel = 'danger' | 'caution' | 'info';
export interface SafetyWarning { code: string; level: WarningLevel; text: string }

const LEVEL_RANK: Record<WarningLevel, number> = { danger: 0, caution: 1, info: 2 };
const sortWarnings = (list: SafetyWarning[]): SafetyWarning[] => [...list].sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level]);

export function evaluatePointSafety(point: LatLon, opts: {
  friendlies: Friendly[];
  dangerCloseM: number;
  zones: FsZone[];
  whatLabel?: string;
}): SafetyWarning[] {
  const out: SafetyWarning[] = [];
  const what = opts.whatLabel || '탄착점';
  const dc = dangerCloseCheck(point, opts.friendlies, opts.dangerCloseM);
  if (dc.hits.length > 0) {
    const n = dc.hits[0];
    out.push({
      code: 'danger-close', level: 'danger',
      text: `Danger Close — ${what}이(가) 아군 ${n.friendly.label || '아군'}에서 ${Math.round(n.distanceM)}m (안전반경 ${Math.round(opts.dangerCloseM)}m 이내)`,
    });
  }
  for (const z of zoneConflicts(point, opts.zones)) {
    if (z.type === 'nfa') {
      out.push({ code: 'nfa', level: 'danger', text: `사격금지구역(NFA) 내부 — ${z.label || z.id} (${what})` });
    } else {
      out.push({ code: 'rfa', level: 'caution', text: `화력제한구역(RFA) 내부 — ${z.label || z.id} (${what})` });
    }
  }
  return sortWarnings(out);
}

function pathSamples(points: LatLon[], stepM: number, maxSamples: number): LatLon[] {
  const out: LatLon[] = [];
  if (!points.length) return out;
  out.push(points[0]);
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const len = distanceM(a, b);
    const n = Math.max(1, Math.min(Math.ceil(len / Math.max(1, stepM)), 120));
    for (let k = 1; k <= n; k++) {
      const f = k / n;
      out.push({ lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f });
      if (out.length >= maxSamples) return out;
    }
  }
  return out;
}

/** 유도 경로(여러 점) 전체에 대해 통제구역·Danger Close 를 검사한다. excludeNear(발사점) 반경 excludeM 안은 발사 위치라 건너뛴다. */
export function evaluatePathSafety(points: LatLon[], opts: {
  friendlies: Friendly[];
  dangerCloseM: number;
  zones: FsZone[];
  whatLabel?: string;
  excludeNear?: LatLon | null;
  excludeM?: number;
}): SafetyWarning[] {
  const out: SafetyWarning[] = [];
  const what = opts.whatLabel || '유도 경로';
  const step = Math.max(25, Math.min(100, opts.dangerCloseM / 2));
  const samples = pathSamples(points, step, 900).filter(s =>
    !(opts.excludeNear && opts.excludeM && distanceM(s, opts.excludeNear) <= opts.excludeM));
  const hitZones = new Map<string, ZoneConflict>();
  const nearestFriend = new Map<string, { friendly: Friendly; distanceM: number }>();
  for (const s of samples) {
    for (const z of zoneConflicts(s, opts.zones)) if (!hitZones.has(z.id)) hitZones.set(z.id, z);
    for (const f of opts.friendlies) {
      const key = f.id || `${f.label || ''}:${f.lat.toFixed(5)},${f.lon.toFixed(5)}`;
      const d = distanceM(s, f);
      const cur = nearestFriend.get(key);
      if (!cur || d < cur.distanceM) nearestFriend.set(key, { friendly: f, distanceM: d });
    }
  }
  for (const z of hitZones.values()) {
    if (z.type === 'nfa') out.push({ code: 'nfa', level: 'danger', text: `유도 경로가 사격금지구역(NFA) 통과 — ${z.label || z.id}` });
    else out.push({ code: 'rfa', level: 'caution', text: `유도 경로가 화력제한구역(RFA) 통과 — ${z.label || z.id}` });
  }
  const dc = [...nearestFriend.values()]
    .filter(h => h.distanceM <= opts.dangerCloseM)
    .sort((a, b) => a.distanceM - b.distanceM);
  if (dc.length > 0) {
    const n = dc[0];
    out.push({
      code: 'danger-close', level: 'danger',
      text: `Danger Close — ${what}이(가) 아군 ${n.friendly.label || '아군'} 반경 ${Math.round(n.distanceM)}m 통과 (안전반경 ${Math.round(opts.dangerCloseM)}m)`,
    });
  }
  return sortWarnings(out);
}

// ── 미사일 · 유도무기 유도 (IP / Waypoint / Lead Point) ───────────────────────

export interface TargetPoint extends LatLon {
  label?: string;
  targetId?: string;
  /** 표적 속도 (kn) */
  speedKn?: number;
  /** 표적 침로 (°) */
  headingDeg?: number;
}

export interface GuidanceOptions {
  launch: LatLon;
  waypoints: LatLon[];
  target: TargetPoint;
  /** 유도탄 평균 속도 (m/s) */
  missileSpeedMps: number;
  maxIter?: number;
}

export interface GuidanceLeg {
  from: LatLon;
  to: LatLon;
  bearingDeg: number;
  mil: number;
  distanceM: number;
  tofS: number;
  cumulativeM: number;
  cumulativeS: number;
}

export interface GuidanceResult {
  legs: GuidanceLeg[];
  /** launch → waypoints → lead */
  path: LatLon[];
  totalM: number;
  totalTofS: number;
  /** 종말 진입 방위각 (Final Attack Heading) — 마지막 구간의 방위각 */
  fahDeg: number;
  fahMil: number;
  /** 예상 요격지점 (이동 표적이면 리드 포인트) */
  lead: LatLon;
  leadMovedM: number;
  leadTimeS: number;
  targetMoving: boolean;
  converged: boolean;
}

export const KN_TO_MPS = 0.514444;
export const DEFAULT_MISSILE_SPEED_MPS = 300;

const polylineLength = (pts: LatLon[]): number => {
  let m = 0;
  for (let i = 1; i < pts.length; i++) m += distanceM(pts[i - 1], pts[i]);
  return m;
};

/**
 * 발사점 → 경유점(1~N) → 표적(또는 리드 포인트)의 유도 경로를 계산한다.
 * 표적이 이동 중(속도>0, 침로 있음)이면 "유도탄 도달 시간 = 경로 길이 / 유도탄 속도" 가 맞는 요격지점을 반복 계산한다.
 */
export function computeGuidance(opts: GuidanceOptions): GuidanceResult | null {
  const speed = opts.missileSpeedMps;
  const tgt = opts.target;
  if (!(speed > 0) || !Number.isFinite(speed) || !Number.isFinite(opts.launch.lat) || !Number.isFinite(opts.launch.lon)
    || !Number.isFinite(tgt.lat) || !Number.isFinite(tgt.lon)) return null;
  const kn = Number(tgt.speedKn) || 0;
  const heading = tgt.headingDeg;
  const moving = kn > 0 && heading != null && Number.isFinite(heading);
  const speedMps = kn * KN_TO_MPS;
  const pathTo = (dest: LatLon): LatLon[] => [opts.launch, ...opts.waypoints, dest];
  let lead: LatLon = { lat: tgt.lat, lon: tgt.lon };
  let t = polylineLength(pathTo(lead)) / speed;
  let converged = !moving;
  if (moving) {
    converged = false;
    const maxIter = opts.maxIter ?? 40;
    for (let i = 0; i < maxIter; i++) {
      lead = movePoint({ lat: tgt.lat, lon: tgt.lon }, heading as number, speedMps * t);
      const nt = polylineLength(pathTo(lead)) / speed;
      if (!Number.isFinite(nt) || nt > 36_000) break;
      if (Math.abs(nt - t) < 0.02) { t = nt; converged = true; break; }
      t = nt;
    }
    lead = movePoint({ lat: tgt.lat, lon: tgt.lon }, heading as number, speedMps * t);
  }
  const path = pathTo(lead);
  const legs: GuidanceLeg[] = [];
  let cumM = 0, cumS = 0;
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    const d = distanceM(a, b);
    const brg = d > 0.01 ? bearingDeg(a, b) : (legs.length ? legs[legs.length - 1].bearingDeg : 0);
    const tofS = d / speed;
    cumM += d;
    cumS += tofS;
    legs.push({ from: a, to: b, bearingDeg: brg, mil: degToMil(brg), distanceM: d, tofS, cumulativeM: cumM, cumulativeS: cumS });
  }
  const last = legs[legs.length - 1];
  return {
    legs, path, totalM: cumM, totalTofS: cumS,
    fahDeg: last?.bearingDeg ?? 0, fahMil: last?.mil ?? 0,
    lead, leadMovedM: distanceM({ lat: tgt.lat, lon: tgt.lon }, lead),
    leadTimeS: cumS, targetMoving: moving, converged,
  };
}

// ── 화력 세션 상태 · 지도 오버레이 ───────────────────────────────────────────

export type FireTab = 'cff' | 'shift' | 'guide' | 'los' | 'zone';
export type FirePickField = 'origin' | 'target' | 'launch' | 'guide-wp' | 'guide-target' | 'los-from' | 'los-to' | 'zone-center';

export interface FireState {
  tab: FireTab;
  /** 발사점/원점 (포대·박격포·내 위치) */
  origin: LatLon | null;
  /** 표적/탄착점 (수정사격에서는 기준 탄착점) */
  target: TargetPoint | null;
  weaponId: WeaponId;
  dangerCloseM: number;
  fireMode: FireMode;
  shift: ShiftInput;
  guide: { launch: LatLon | null; waypoints: LatLon[]; target: TargetPoint | null; missileSpeedMps: number };
  los: { from: LatLon | null; to: LatLon | null; observerHeightM: number; targetHeightM: number };
  zone: { type: ZoneType; center: LatLon | null; radiusM: number; label: string };
}

export function makeFireState(tab: FireTab, opts: { self?: LatLon | null; target?: TargetPoint | null } = {}): FireState {
  const self = opts.self || null;
  const t = opts.target || null;
  const weapon = weaponById('mortar81');
  return {
    tab,
    origin: self,
    target: t,
    weaponId: weapon.id,
    dangerCloseM: weapon.dangerCloseM,
    fireMode: 'low',
    shift: { rightM: 0, addM: 0, upM: 0 },
    guide: { launch: self, waypoints: [], target: t, missileSpeedMps: DEFAULT_MISSILE_SPEED_MPS },
    los: { from: self, to: t ? { lat: t.lat, lon: t.lon } : null, observerHeightM: 1.7, targetHeightM: 2.0 },
    zone: { type: 'nfa', center: t ? { lat: t.lat, lon: t.lon } : null, radiusM: 500, label: '' },
  };
}

export interface Elevations {
  originM?: number | null;
  targetM?: number | null;
  launchM?: number | null;
  guideTargetM?: number | null;
}

export interface LosOverlaySegment { from: LatLon; to: LatLon; visible: boolean }

export interface FireContext {
  friendlies: Friendly[];
  zones: FsZone[];
  elev?: Elevations;
  mgrs?: (p: LatLon) => string;
  losSegments?: LosOverlaySegment[] | null;
  losFallback?: boolean;
}

export type FireFeatureKind = 'line' | 'area' | 'pt' | 'label';

export interface FireFeatureProperties {
  fs: FireFeatureKind;
  color?: string;
  label?: string;
  dash?: boolean;
}

export type FireOverlayFeature =
  | { type: 'Feature'; geometry: { type: 'Point'; coordinates: [number, number] }; properties: FireFeatureProperties }
  | { type: 'Feature'; geometry: { type: 'LineString'; coordinates: [number, number][] }; properties: FireFeatureProperties }
  | { type: 'Feature'; geometry: { type: 'Polygon'; coordinates: [number, number][][] }; properties: FireFeatureProperties };

export interface FireOverlay { features: FireOverlayFeature[] }

export interface FirePicture {
  solution: FireSolution | null;
  shift: ShiftResult | null;
  shiftSolution: FireSolution | null;
  guidance: GuidanceResult | null;
  warnings: SafetyWarning[];
  overlay: FireOverlay;
}

export const FS_COLORS = {
  origin: '#22e3ff',
  target: '#ff8a1f',
  danger: '#ff4040',
  guide: '#f5d000',
  lead: '#ff4040',
  visible: '#2fd36b',
  occluded: '#ff4040',
  nfa: '#ff4040',
  rfa: '#ffb020',
  muted: '#94a3b8',
};

export const padMil = (mil: number): string => String(Math.round(mil) % NATO_MIL).padStart(4, '0');
export const padBearing = (deg: number): string => String(Math.round(normalizeDeg(deg)) % 360).padStart(3, '0');
export const fmtDist = (m: number): string => (m < 1000 ? `${Math.round(m)}m` : `${(m / 1000).toFixed(m < 10_000 ? 2 : 1)}km`);
export const fmtTof = (s: number): string => {
  if (!Number.isFinite(s)) return '-';
  if (s < 90) return `${s.toFixed(s < 10 ? 2 : 1)}초`;
  return `${Math.floor(s / 60)}분 ${String(Math.round(s % 60)).padStart(2, '0')}초`;
};

const featurePt = (p: LatLon, color: string): FireOverlayFeature => ({
  type: 'Feature', geometry: { type: 'Point', coordinates: [p.lon, p.lat] }, properties: { fs: 'pt', color },
});
const featureLabel = (p: LatLon, label: string, color: string): FireOverlayFeature => ({
  type: 'Feature', geometry: { type: 'Point', coordinates: [p.lon, p.lat] }, properties: { fs: 'label', label, color },
});
const featureLine = (pts: LatLon[], color: string, dash = false): FireOverlayFeature => ({
  type: 'Feature', geometry: { type: 'LineString', coordinates: pts.map(p => [p.lon, p.lat]) }, properties: { fs: 'line', color, dash },
});
const circleRing = (center: LatLon, radiusM: number, steps = 64): [number, number][] => {
  const ring: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const p = movePoint(center, (i / steps) * 360, radiusM);
    ring.push([p.lon, p.lat]);
  }
  ring[ring.length - 1] = ring[0];
  return ring;
};
const featureCircle = (center: LatLon, radiusM: number, color: string): FireOverlayFeature => ({
  type: 'Feature', geometry: { type: 'Polygon', coordinates: [circleRing(center, radiusM)] }, properties: { fs: 'area', color },
});

/** 발사선·수정사격에서 쓸 "원점 기준 새 탄착 해" (고도는 기준 탄착 고도 + 상하 보정으로 근사) */
function shiftFireSolution(origin: LatLon | null, known: LatLon, impact: LatLon, state: FireState, elev: Elevations | undefined): FireSolution | null {
  if (!origin) return null;
  const baseTargetM = elev?.targetM;
  const targetElevM = typeof baseTargetM === 'number' && Number.isFinite(baseTargetM) ? baseTargetM + (state.shift.upM || 0) : null;
  return computeFireSolution(origin, impact, {
    weaponId: state.weaponId, originElevM: elev?.originM ?? null, targetElevM, dangerCloseM: state.dangerCloseM, fireMode: state.fireMode,
  });
}

export function computeFirePicture(state: FireState, ctx: FireContext): FirePicture {
  const mgrsText = (p: LatLon) => (ctx.mgrs ? ctx.mgrs(p) : coordText(p));
  const features: FireOverlayFeature[] = [];
  let solution: FireSolution | null = null;
  let shift: ShiftResult | null = null;
  let shiftSolution: FireSolution | null = null;
  let guidance: GuidanceResult | null = null;
  let warnings: SafetyWarning[] = [];

  if (state.tab === 'cff' && state.origin && state.target) {
    solution = computeFireSolution(state.origin, state.target, {
      weaponId: state.weaponId, originElevM: ctx.elev?.originM ?? null, targetElevM: ctx.elev?.targetM ?? null,
      dangerCloseM: state.dangerCloseM, fireMode: state.fireMode,
    });
    features.push(featureLine([state.origin, state.target], FS_COLORS.target));
    features.push(featurePt(state.origin, FS_COLORS.origin));
    features.push(featureLabel(state.origin, `원점 ${mgrsText(state.origin)}`, FS_COLORS.origin));
    features.push(featurePt(state.target, FS_COLORS.target));
    const tofTxt = solution.tofS != null ? `T+${solution.tofS.toFixed(1)}s` : 'TOF -';
    features.push(featureLabel(state.target, `탄착 ${padBearing(solution.bearingDeg)}°/${padMil(solution.mil)}mil · ${fmtDist(solution.rangeM)} · ${tofTxt}`, FS_COLORS.target));
    features.push(featureCircle(state.target, solution.dangerCloseM, FS_COLORS.danger));
    warnings = evaluatePointSafety(state.target, { friendlies: ctx.friendlies, dangerCloseM: solution.dangerCloseM, zones: ctx.zones, whatLabel: '탄착점' });
    if (!solution.valid) {
      warnings.push({ code: 'ballistic', level: 'caution', text: `탄도 해 없음 — ${solution.weapon.ko} 최대 ${fmtDist(solution.weapon.maxRangeM)} (현재 ${fmtDist(solution.rangeM)})` });
    } else if (!solution.inRange) {
      warnings.push({ code: 'range', level: 'caution', text: `유효사거리 밖 — ${solution.weapon.ko} ${fmtDist(solution.weapon.minRangeM)}~${fmtDist(solution.weapon.maxRangeM)} (현재 ${fmtDist(solution.rangeM)})` });
    }
    if (solution.deltaH == null) warnings.push({ code: 'dem-missing', level: 'info', text: '고도 자료(DEM) 없음 — 고저차 0m로 계산했습니다' });
  } else if (state.tab === 'shift' && state.target) {
    const known = state.target;
    shift = computeShift(state.origin, known, state.shift);
    shiftSolution = shiftFireSolution(state.origin, known, shift.impact, state, ctx.elev);
    if (state.origin) {
      features.push(featureLine([state.origin, known], FS_COLORS.muted, true));
      features.push(featureLine([state.origin, shift.impact], FS_COLORS.target));
      features.push(featurePt(state.origin, FS_COLORS.origin));
      features.push(featureLabel(state.origin, `원점 ${mgrsText(state.origin)}`, FS_COLORS.origin));
    }
    features.push(featurePt(known, FS_COLORS.muted));
    features.push(featurePt(shift.impact, FS_COLORS.lead));
    const brgTxt = shift.bearingFromOriginDeg != null ? `${padBearing(shift.bearingFromOriginDeg)}°/${padMil(shift.milFromOrigin ?? 0)}mil · ` : '';
    features.push(featureLabel(shift.impact, `수정 탄착 ${mgrsText(shift.impact)} · ${brgTxt}${shift.rangeFromOriginM != null ? fmtDist(shift.rangeFromOriginM) : `Δ${Math.round(shift.offsetM)}m`}`, FS_COLORS.lead));
    features.push(featureCircle(shift.impact, state.dangerCloseM, FS_COLORS.danger));
    warnings = evaluatePointSafety(shift.impact, { friendlies: ctx.friendlies, dangerCloseM: state.dangerCloseM, zones: ctx.zones, whatLabel: '수정 탄착점' });
    if (shiftSolution && !shiftSolution.inRange) {
      warnings.push({ code: 'range', level: 'caution', text: `유효사거리 밖 — ${shiftSolution.weapon.ko} ${fmtDist(shiftSolution.weapon.minRangeM)}~${fmtDist(shiftSolution.weapon.maxRangeM)} (현재 ${fmtDist(shiftSolution.rangeM)})` });
    }
  } else if (state.tab === 'guide') {
    const launch = state.guide.launch || state.origin;
    const target = state.guide.target || state.target;
    if (launch && target) {
      guidance = computeGuidance({ launch, waypoints: state.guide.waypoints, target, missileSpeedMps: state.guide.missileSpeedMps });
      if (guidance) {
        for (const leg of guidance.legs) features.push(featureLine([leg.from, leg.to], FS_COLORS.guide));
        if (guidance.legs.length <= 6 && guidance.totalM > 1500) {
          for (let i = 0; i < guidance.legs.length; i++) {
            const leg = guidance.legs[i];
            if (leg.distanceM < 500) continue; // 짧은 구간은 라벨이 겹쳐 생략
            const mid: LatLon = { lat: (leg.from.lat + leg.to.lat) / 2, lon: (leg.from.lon + leg.to.lon) / 2 };
            features.push(featureLabel(mid, `L${i + 1} ${padBearing(leg.bearingDeg)}° ${fmtDist(leg.distanceM)} T+${leg.tofS.toFixed(0)}s`, FS_COLORS.guide));
          }
        }
        state.guide.waypoints.forEach((w, i) => {
          features.push(featurePt(w, FS_COLORS.guide));
          features.push(featureLabel(w, `IP${i + 1} ${mgrsText(w)}`, FS_COLORS.guide));
        });
        features.push(featurePt(launch, FS_COLORS.origin));
        features.push(featureLabel(launch, '발사점', FS_COLORS.origin));
        if (guidance.targetMoving) {
          features.push(featurePt(target, FS_COLORS.target));
          features.push(featureLabel(target, `표적 ${mgrsText(target)}`, FS_COLORS.target));
          features.push(featureLine([target, guidance.lead], FS_COLORS.target, true));
        }
        features.push(featurePt(guidance.lead, FS_COLORS.lead));
        features.push(featureLabel(guidance.lead, `${guidance.targetMoving ? '리드 포인트' : '표적'} ${mgrsText(guidance.lead)} · FAH ${padBearing(guidance.fahDeg)}°/${padMil(guidance.fahMil)}mil`, FS_COLORS.lead));
        warnings = evaluatePathSafety(guidance.path, {
          friendlies: ctx.friendlies, dangerCloseM: state.dangerCloseM, zones: ctx.zones, whatLabel: '유도 경로',
          excludeNear: launch, excludeM: state.dangerCloseM,
        });
        if (!guidance.converged) warnings.push({ code: 'lead-diverged', level: 'caution', text: '리드 포인트 계산 미수렴 — 표적 속도·침로를 확인하세요' });
      }
    }
  } else if (state.tab === 'los') {
    const from = state.los.from, to = state.los.to;
    if (from && to) {
      features.push(featurePt(from, FS_COLORS.origin));
      features.push(featureLabel(from, '관측점', FS_COLORS.origin));
      features.push(featurePt(to, FS_COLORS.target));
      features.push(featureLabel(to, '표적', FS_COLORS.target));
      if (ctx.losSegments?.length) {
        for (const seg of ctx.losSegments) features.push(featureLine([seg.from, seg.to], seg.visible ? FS_COLORS.visible : FS_COLORS.occluded));
      }
      if (ctx.losFallback) warnings.push({ code: 'los-fallback', level: 'caution', text: 'DEM 고도 자료를 불러오지 못해 평탄 지형(0m) 기준으로 표시했습니다' });
    }
  } else if (state.tab === 'zone' && state.zone.center) {
    const zc = state.zone.radiusM > 0 ? state.zone.radiusM : 500;
    const color = state.zone.type === 'nfa' ? FS_COLORS.nfa : FS_COLORS.rfa;
    features.push(featureCircle(state.zone.center, zc, color));
    features.push(featurePt(state.zone.center, color));
    features.push(featureLabel(movePoint(state.zone.center, 0, zc), `${state.zone.type === 'nfa' ? 'NFA 사격금지' : 'RFA 화력제한'} · ${fmtDist(zc)}`, color));
  }

  return { solution, shift, shiftSolution, guidance, warnings: sortWarnings(warnings), overlay: { features } };
}
