import type { Target } from './types';

/** 기준점(내 위치 또는 자함)과 표적의 최근접점(CPA) — 등속 직선 운동 가정의 규칙 계산. AI 가 아니다. */
export interface Reference { lat: number; lon: number; speed: number; heading: number; label: string }

export interface Cpa {
  /** 현재 거리 NM */
  range: number;
  /** 최근접까지 분. 이미 멀어지는 중이면 null */
  minutes: number | null;
  /** 최근접 거리 NM */
  cpa: number;
}

const rad = (d: number) => (d * Math.PI) / 180;

function velocity(speedKn: number, headingDeg: number): [number, number] {
  return [speedKn * Math.sin(rad(headingDeg)), speedKn * Math.cos(rad(headingDeg))];
}

export function cpa(ref: Reference, t: Target): Cpa {
  const px = (t.longitude - ref.lon) * 60 * Math.cos(rad((t.latitude + ref.lat) / 2));
  const py = (t.latitude - ref.lat) * 60;
  const [tx, ty] = velocity(t.speed ?? 0, t.heading ?? 0);
  const [rx, ry] = velocity(ref.speed, ref.heading);
  const vx = tx - rx;
  const vy = ty - ry;
  const range = Math.hypot(px, py);
  const v2 = vx * vx + vy * vy;
  const tHours = v2 > 1e-6 ? -(px * vx + py * vy) / v2 : 0;
  if (tHours <= 0) return { range, minutes: null, cpa: range };
  return { range, minutes: tHours * 60, cpa: Math.hypot(px + vx * tHours, py + vy * tHours) };
}

const HOSTILE_RANK: Record<string, number> = { enemy: 0, danger: 1, unidentified: 2 };

/** 가장 먼저 살펴야 할 표적: 적·위험·미식별 중 접근 중이고 최근접이 가까운 것 */
export function primaryThreat(ref: Reference | null, targets: Target[]): { t: Target; c: Cpa } | null {
  if (!ref) return null;
  const rows = targets
    .filter(t => t.status && t.status in HOSTILE_RANK)
    .map(t => ({ t, c: cpa(ref, t) }));
  if (!rows.length) return null;
  rows.sort((a, b) => {
    const aw = a.c.minutes != null ? 0 : 1;
    const bw = b.c.minutes != null ? 0 : 1;
    return aw - bw || HOSTILE_RANK[a.t.status!] - HOSTILE_RANK[b.t.status!] || a.c.cpa - b.c.cpa;
  });
  return rows[0];
}
