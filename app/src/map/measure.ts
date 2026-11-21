/**
 * 선 길이 · 구역 면적 측정과 표기 (km · mile, km² · mi²), 원형 구역 만들기.
 * 전술 규모(수십 km)에서는 구역 중심 위도로 펼친 평면 근사로 충분하다 (오차 0.5% 미만).
 */
import { circle as circleRing, distanceNm } from '../geo';

type LngLat = [number, number];
const M_PER_MI = 1609.344;
const M2_PER_MI2 = M_PER_MI * M_PER_MI;
const M_PER_DEG = 111_320;

export const metersBetween = (a: LngLat, b: LngLat) => distanceNm(a[1], a[0], b[1], b[0]) * 1852;

export function lineLength(coords: LngLat[]): number {
  let m = 0;
  for (let i = 1; i < coords.length; i++) m += metersBetween(coords[i - 1], coords[i]);
  return m;
}

/** 다각형 면적(m²). 닫힌 고리든 열린 점 목록이든 된다 */
export function polygonArea(ring: LngLat[]): number {
  const pts = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring;
  if (pts.length < 3) return 0;
  const lat0 = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const kx = Math.cos((lat0 * Math.PI) / 180) * M_PER_DEG;
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * kx * (y2 * M_PER_DEG) - x2 * kx * (y1 * M_PER_DEG);
  }
  return Math.abs(a) / 2;
}

/** 원형 구역의 고리 (서버·ATHENA 는 다각형으로 다룬다) */
export function circlePolygon(center: LngLat, radiusM: number, steps = 72): LngLat[] {
  return circleRing(center[1], center[0], radiusM / 1852, steps) as LngLat[];
}

/** 선의 길이 절반 지점 (라벨 자리) */
export function midpointAlong(coords: LngLat[]): LngLat {
  const half = lineLength(coords) / 2;
  let acc = 0;
  for (let i = 1; i < coords.length; i++) {
    const seg = metersBetween(coords[i - 1], coords[i]);
    if (acc + seg >= half && seg > 0) {
      const t = (half - acc) / seg;
      return [coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * t, coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * t];
    }
    acc += seg;
  }
  return coords[Math.floor(coords.length / 2)];
}

export function ringCenter(ring: LngLat[]): LngLat {
  const n = Math.max(1, ring.length - (ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] ? 1 : 0));
  return [ring.slice(0, n).reduce((s, p) => s + p[0], 0) / n, ring.slice(0, n).reduce((s, p) => s + p[1], 0) / n];
}

const dec = (v: number) => (v < 10 ? 2 : v < 100 ? 1 : 0);

/** 길이: 1km 미만은 m, 그 위는 km · 같이 mile */
export function fmtLength(m: number): string {
  const mi = m / M_PER_MI;
  const miTxt = `${mi.toFixed(dec(mi))} mi`;
  return m < 1000 ? `${Math.round(m)} m · ${miTxt}` : `${(m / 1000).toFixed(dec(m / 1000))} km · ${miTxt}`;
}

/** 면적: 0.1km² 미만은 ha · acre, 그 위는 km² · mi² */
export function fmtArea(m2: number): string {
  const km2 = m2 / 1e6;
  if (km2 < 0.1) return `${(m2 / 10_000).toFixed(2)} ha · ${(m2 / 4046.8564).toFixed(1)} ac`;
  const mi2 = m2 / M2_PER_MI2;
  return `${km2.toFixed(dec(km2))} km² · ${mi2.toFixed(dec(mi2))} mi²`;
}

/** 원형 구역 정보 (data.circle) */
export interface CircleInfo { c: LngLat; r: number }
export const isCircle = (v: unknown): v is CircleInfo =>
  !!v && typeof v === 'object' && Array.isArray((v as CircleInfo).c) && typeof (v as CircleInfo).r === 'number';
