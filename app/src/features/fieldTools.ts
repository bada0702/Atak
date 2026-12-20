/**
 * 야전 도구 순수 로직 — Bloodhound 실시간 표적 추적(방위·Mil·거리·접근속도·ETA)과
 * Geofence(적/표적 진입 감시 · 아군 이탈 감시) 상태 전이 판정·경계 오버레이.
 *
 * 외부 모듈을 import 하지 않는다 (node --test 로 시험: app/tests/fieldKit.test.ts).
 * 각도는 진북 기준 도(°), 거리는 m, NATO Mil 은 6400 Mil 원(360° = 6400)을 쓴다.
 */

export interface LatLon { lat: number; lon: number }
export type LngLat = [number, number];

export const D2R = Math.PI / 180;
export const R2D = 180 / Math.PI;
const EARTH_R_M = 6371008.8;
export const NATO_MIL = 6400;
export const KN_TO_MPS = 0.514444;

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

/** from 에서 방위각 bearing(°), 거리 meters(m) 만큼 간 지점 */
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

export const padBearing = (deg: number): string => String(Math.round(normalizeDeg(deg)) % 360).padStart(3, '0');
export const padMil = (mil: number): string => String(Math.round(mil) % NATO_MIL).padStart(4, '0');

// ── Bloodhound 실시간 표적 추적 ─────────────────────────────────────────────

export interface BloodhoundOptions {
  /** 대상 속도 (kn) · 침로 (°) */
  targetSpeedKn?: number | null;
  targetHeadingDeg?: number | null;
  /** 추적 주체(내 위치·자함) 속도 (kn) · 침로 (°) */
  selfSpeedKn?: number | null;
  selfHeadingDeg?: number | null;
}

export interface BloodhoundInfo {
  bearingDeg: number;
  mil: number;
  distanceM: number;
  distanceKm: number;
  distanceNm: number;
  /** 접근 속도 (m/s). 양수 = 가까워짐, 음수 = 멀어짐 */
  closingMps: number;
  closingKn: number;
  /** 접근 중일 때만 거리/접근속도 (초) */
  etaS: number | null;
  etaText: string;
  bearingText: string;
  distanceText: string;
}

function velocityMps(speedKn: number | null | undefined, headingDeg: number | null | undefined): { e: number; n: number } {
  const kn = Number(speedKn) || 0;
  const h = Number(headingDeg);
  if (!(kn > 0) || headingDeg == null || !Number.isFinite(h)) return { e: 0, n: 0 };
  const v = kn * KN_TO_MPS;
  return { e: v * Math.sin(h * D2R), n: v * Math.cos(h * D2R) };
}

export function fmtEta(s: number | null): string {
  if (s == null || !Number.isFinite(s)) return '—';
  if (s < 60) return `${Math.max(1, Math.round(s))}초`;
  if (s < 3600) {
    const m = Math.floor(s / 60), sec = Math.round(s % 60);
    return sec > 0 && sec < 60 ? `${m}분 ${String(sec).padStart(2, '0')}초` : `${Math.round(s / 60)}분`;
  }
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  return `${h}시간 ${String(m % 60).padStart(2, '0')}분`;
}

/** 내 위치(자함/GPS) → 대상 사이 방위·Mil·거리·접근속도 기반 ETA */
export function computeBloodhound(from: LatLon, to: LatLon, opts: BloodhoundOptions = {}): BloodhoundInfo {
  const brg = bearingDeg(from, to);
  const d = distanceM(from, to);
  // from → to 단위 방향 (동, 북) — 짧은 거리에서도 안정적인 국소 평면
  const dLat = (to.lat - from.lat) * D2R * EARTH_R_M;
  const dLon = (to.lon - from.lon) * D2R * EARTH_R_M * Math.cos(((from.lat + to.lat) / 2) * D2R);
  const len = Math.hypot(dLat, dLon);
  const ux = len > 0.01 ? dLon / len : 0;
  const uy = len > 0.01 ? dLat / len : 1;
  const vT = velocityMps(opts.targetSpeedKn, opts.targetHeadingDeg);
  const vS = velocityMps(opts.selfSpeedKn, opts.selfHeadingDeg);
  const rangeRate = (vT.e - vS.e) * ux + (vT.n - vS.n) * uy; // m/s, + = 멀어짐
  const closingMps = -rangeRate;
  const closingKn = closingMps / KN_TO_MPS;
  const etaS = closingMps > 0.05 && d > 0 ? d / closingMps : null;
  const km = d / 1000;
  const nm = d / 1852;
  const distanceText = d < 1000
    ? `${Math.round(d)}m (${nm.toFixed(2)}NM)`
    : `${km.toFixed(km < 10 ? 2 : 1)}km (${nm.toFixed(nm < 10 ? 2 : 1)}NM)`;
  return {
    bearingDeg: brg, mil: degToMil(brg), distanceM: d, distanceKm: km, distanceNm: nm,
    closingMps, closingKn, etaS, etaText: fmtEta(etaS),
    bearingText: `${padBearing(brg)}° / ${padMil(degToMil(brg))}mil`,
    distanceText,
  };
}

/** 추적 배지 한 줄 문구 */
export function bloodhoundText(name: string, info: BloodhoundInfo): string {
  const eta = info.etaS != null ? `ETA ${info.etaText}` : info.closingMps < -0.05 ? '멀어지는 중' : '접근 없음';
  return `${name} · ${info.bearingText} · ${info.distanceText} · ${eta}`;
}

// ── Geofence 침입·이탈 경보 ──────────────────────────────────────────────────

export type GeofenceMode = 'enemy-enter' | 'friendly-exit';
export type GeofenceGroup = 'enemy' | 'friendly';

export const GEOFENCE_MODE_KO: Record<GeofenceMode, string> = {
  'enemy-enter': '적/표적 진입 감시',
  'friendly-exit': '아군 이탈 감시',
};
export const GEOFENCE_COLOR: Record<GeofenceMode, string> = {
  'enemy-enter': '#ff4040',
  'friendly-exit': '#22e3ff',
};

export type GeofenceShape =
  | { kind: 'circle'; center: LatLon; radiusM: number }
  | { kind: 'polygon'; ring: LngLat[] };

export interface GeofenceRule {
  id: string;
  label: string;
  mode: GeofenceMode;
  shape: GeofenceShape;
  sound: boolean;
  enabled: boolean;
}

export interface GeofenceTrack {
  /** 규칙 간 공통 키(예: `t:표적id`, `f:사용자id`) */
  key: string;
  label: string;
  lat: number;
  lon: number;
  group: GeofenceGroup;
}

export interface GeofenceEvent {
  ruleId: string;
  ruleLabel: string;
  mode: GeofenceMode;
  entityKey: string;
  label: string;
  group: GeofenceGroup;
  transition: 'enter' | 'exit';
  message: string;
  at: number;
  sound: boolean;
}

export interface GeofenceEvaluation {
  /** 다음 판정에 넘길 상태(키 `${ruleId}|${entityKey}` → 안에 있음) */
  next: Record<string, boolean>;
  events: GeofenceEvent[];
}

/** [lon, lat] 링 점 포함 판정 (광선 투사) */
export function pointInRing(lon: number, lat: number, ring: LngLat[]): boolean {
  if (!ring || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    const hit = ((yi > lat) !== (yj > lat)) && (lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi);
    if (hit) inside = !inside;
  }
  return inside;
}

export function geofenceContains(shape: GeofenceShape, point: LatLon): boolean {
  if (shape.kind === 'circle') return distanceM(point, shape.center) <= shape.radiusM;
  return pointInRing(point.lon, point.lat, shape.ring);
}

/** 원형 경계 닫힌 고리 [lon, lat][] (경계 오버레이용) */
export function geofenceCircleRing(center: LatLon, radiusM: number, steps = 56): LngLat[] {
  const ring: LngLat[] = [];
  for (let i = 0; i <= steps; i++) {
    const p = movePoint(center, (i / steps) * 360, radiusM);
    ring.push([p.lon, p.lat]);
  }
  ring[ring.length - 1] = ring[0];
  return ring;
}

/** 공유 구역(area) 객체에서 원형·다각형 경계를 읽는다. 경계로 쓸 수 없으면 null */
export function shapeFromAreaObject(o: { id: string; kind: string; data: Record<string, unknown> }): GeofenceShape | null {
  if (o.kind !== 'area' || !o.data || typeof o.data !== 'object') return null;
  const circ = o.data.circle as { c?: unknown; r?: unknown } | undefined;
  if (circ && Array.isArray(circ.c) && circ.c.length === 2) {
    const lon = Number(circ.c[0]), lat = Number(circ.c[1]), r = Number(circ.r);
    if (Number.isFinite(lon) && Number.isFinite(lat) && Number.isFinite(r) && r > 0) {
      return { kind: 'circle', center: { lat, lon }, radiusM: r };
    }
  }
  const geom = o.data.geom as { type?: string; coordinates?: unknown } | undefined;
  if (geom && geom.type === 'Polygon' && Array.isArray(geom.coordinates)) {
    const ring = (geom.coordinates as unknown[])[0];
    if (Array.isArray(ring) && ring.length >= 3 && ring.every(p => Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))) {
      return { kind: 'polygon', ring: (ring as unknown[]).map(p => [Number((p as number[])[0]), Number((p as number[])[1])] as LngLat) };
    }
  }
  return null;
}

export interface LocalGeofenceRule { mode?: GeofenceMode | null; sound?: boolean }

const isMode = (v: unknown): v is GeofenceMode => v === 'enemy-enter' || v === 'friendly-exit';

/**
 * 지도 구역(area)과 단말에 저장한 규칙(또는 구역 data.geofenceMode)으로 감시 규칙 목록을 만든다.
 * localRules[id].mode === null 이면 감시 끔(구역 data 보다 우선).
 */
export function buildGeofenceRules(
  objects: { id: string; kind: string; data: Record<string, unknown> }[],
  localRules: Record<string, LocalGeofenceRule> = {},
): GeofenceRule[] {
  const out: GeofenceRule[] = [];
  for (const o of objects) {
    const shape = shapeFromAreaObject(o);
    if (!shape) continue;
    const local = localRules[o.id];
    const sharedMode = isMode(o.data.geofenceMode) ? o.data.geofenceMode : null;
    let mode: GeofenceMode | null;
    if (local && 'mode' in local) mode = isMode(local.mode) ? local.mode : null;
    else mode = sharedMode;
    if (!mode) continue;
    const label = typeof o.data.label === 'string' && o.data.label.trim() ? o.data.label.trim() : (shape.kind === 'circle' ? `반경 ${Math.round(shape.radiusM)}m 구역` : '구역');
    const sound = local && typeof local.sound === 'boolean' ? local.sound : o.data.geofenceSound !== false;
    out.push({ id: o.id, label, mode, shape, sound, enabled: true });
  }
  return out;
}

/**
 * 규칙별·개체별 경계 안/밖 상태를 비교해 상태 전이 시에만 1회 경보 이벤트를 만든다.
 * - enemy-enter: 밖→안 진입(enter)에서 경보. 처음 본 개체가 이미 안에 있으면 1회 경보.
 * - friendly-exit: 안→밖 이탈(exit)에서 경보. 처음 본 개체는 현재 상태로 조용히 등록한다.
 * - 경계를 벗어나면 상태가 풀려 다음에 다시 넘을 때 또 경보한다(중복 알람 방지).
 */
export function evaluateGeofences(
  rules: GeofenceRule[],
  tracks: GeofenceTrack[],
  prev: Record<string, boolean>,
  now: number = Date.now(),
): GeofenceEvaluation {
  const next: Record<string, boolean> = {};
  const events: GeofenceEvent[] = [];
  const activeRuleIds = new Set(rules.map(r => r.id));
  // 사라진 규칙의 상태는 버리고, 남은 규칙의 상태는 이어 간다
  for (const k of Object.keys(prev)) {
    const rid = k.split('|')[0];
    if (activeRuleIds.has(rid)) next[k] = prev[k];
  }
  for (const rule of rules) {
    if (!rule.enabled) continue;
    for (const tr of tracks) {
      if (!Number.isFinite(tr.lat) || !Number.isFinite(tr.lon)) continue;
      if (rule.mode === 'enemy-enter' && tr.group !== 'enemy') continue;
      if (rule.mode === 'friendly-exit' && tr.group !== 'friendly') continue;
      const key = `${rule.id}|${tr.key}`;
      const inside = geofenceContains(rule.shape, tr);
      const had = Object.prototype.hasOwnProperty.call(prev, key);
      next[key] = inside;
      if (!had) {
        if (rule.mode === 'enemy-enter' && inside) events.push(makeGeofenceEvent(rule, tr, 'enter', now));
        continue;
      }
      const was = prev[key];
      if (rule.mode === 'enemy-enter' && !was && inside) events.push(makeGeofenceEvent(rule, tr, 'enter', now));
      else if (rule.mode === 'friendly-exit' && was && !inside) events.push(makeGeofenceEvent(rule, tr, 'exit', now));
    }
  }
  return { next, events };
}

function makeGeofenceEvent(rule: GeofenceRule, tr: GeofenceTrack, transition: 'enter' | 'exit', at: number): GeofenceEvent {
  const coord = `${tr.lat.toFixed(4)}, ${tr.lon.toFixed(4)}`;
  const message = transition === 'enter'
    ? `[경계 침입] ${tr.label}이(가) '${rule.label}' 경계 안으로 진입 · ${coord}`
    : `[경계 이탈] 아군 ${tr.label}이(가) '${rule.label}' 경계 밖으로 이탈 · ${coord}`;
  return {
    ruleId: rule.id, ruleLabel: rule.label, mode: rule.mode, entityKey: tr.key, label: tr.label,
    group: tr.group, transition, message, at, sound: rule.sound,
  };
}

export interface FieldOverlayFeature {
  type: 'Feature';
  geometry:
    | { type: 'Point'; coordinates: [number, number] }
    | { type: 'LineString'; coordinates: [number, number][] }
    | { type: 'Polygon'; coordinates: [number, number][][] };
  properties: { field: 'area' | 'line' | 'pt' | 'label'; color?: string; label?: string; dash?: boolean; width?: number };
}

export interface FieldOverlay { features: FieldOverlayFeature[] }

/** Bloodhound 점선 추적선 + 방위·거리·ETA 라벨 */
export function bloodhoundOverlay(from: LatLon, to: LatLon, info: BloodhoundInfo): FieldOverlayFeature[] {
  const color = '#22e3ff';
  const dist = info.distanceM < 1000 ? `${Math.round(info.distanceM)}m` : `${info.distanceKm.toFixed(2)}km`;
  const eta = info.etaS != null ? `ETA ${info.etaText}` : info.closingMps < -0.05 ? 'OPENING' : 'STOP';
  const mid = { lat: (from.lat + to.lat) / 2, lon: (from.lon + to.lon) / 2 };
  return [
    { type: 'Feature', geometry: { type: 'LineString', coordinates: [[from.lon, from.lat], [to.lon, to.lat]] }, properties: { field: 'line', color, dash: true, width: 2.4 } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [to.lon, to.lat] }, properties: { field: 'pt', color } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [mid.lon, mid.lat] }, properties: { field: 'label', color: '#7dd3fc', label: `BH ${info.bearingText} · ${dist} · ${eta}` } },
  ];
}

/** 감시 중인 경계 고리와 라벨(최근 경보가 난 규칙은 굵게) */
export function geofenceOverlayFeatures(rules: GeofenceRule[], alertRuleIds: Iterable<string> = []): FieldOverlayFeature[] {
  const alert = new Set(alertRuleIds);
  const feats: FieldOverlayFeature[] = [];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const ring = rule.shape.kind === 'circle' ? geofenceCircleRing(rule.shape.center, rule.shape.radiusM) : rule.shape.ring;
    const hot = alert.has(rule.id);
    const color = hot ? '#ffffff' : GEOFENCE_COLOR[rule.mode];
    const top: LatLon = rule.shape.kind === 'circle'
      ? movePoint(rule.shape.center, 0, rule.shape.radiusM)
      : { lat: Math.max(...ring.map(p => p[1])), lon: ring.reduce((s, p) => s + p[0], 0) / Math.max(1, ring.length) };
    feats.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring] }, properties: { field: 'area', color, dash: true, width: hot ? 4 : 2 } });
    feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [top.lon, top.lat] }, properties: { field: 'label', color: GEOFENCE_COLOR[rule.mode], label: `경계 ${GEOFENCE_MODE_KO[rule.mode]}${hot ? ' · ALERT' : ''}` } });
  }
  return feats;
}
