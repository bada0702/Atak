// 이동 경로(항적) 기록. 단말에서 본 위치를 시간과 함께 쌓는다.
// - 'me'      : 내 GPS. 단말에 저장해 앱을 다시 열어도 24시간치가 남는다
// - 't:<id>'  : ATHENA 표적, 'p:<id>' : 팀원. 앱이 켜져 있는 동안 본 것만 (최근 6시간)
// 서버에는 올리지 않는다. 일정 거리 이상 움직였을 때만 점을 더해 저대역·저장 공간을 아낀다.
import { useCallback, useEffect, useRef, useState } from 'react';
import { distKm } from '../features/missions';
import type { Fix } from '../geo';

export interface TrailPt { lat: number; lon: number; t: number }
export interface Trails { get(key: string): TrailPt[]; clear(key: string): void; version: number }

const STORE_KEY = 'athena.trail.me';
const ME = { minM: 15, keepMs: 24 * 3600_000, max: 2000 };
const OTHER = { minM: 40, keepMs: 6 * 3600_000, max: 500 };

function loadMe(): TrailPt[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
    const cut = Date.now() - ME.keepMs;
    return Array.isArray(raw)
      ? raw.filter(p => p && Number.isFinite(p.lat) && Number.isFinite(p.lon) && Number.isFinite(p.t) && p.t >= cut)
      : [];
  } catch {
    return [];
  }
}

export function useTrails(
  fix: Fix | null,
  targets: { id: string; latitude: number; longitude: number }[],
  positions: { user_id: string; lat: number; lon: number; t: number }[],
): Trails {
  const store = useRef<Map<string, TrailPt[]> | null>(null);
  if (!store.current) store.current = new Map([['me', loadMe()]]);
  const [version, setVersion] = useState(0);

  const push = useCallback((key: string, lat: number, lon: number, t: number): boolean => {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
    const rule = key === 'me' ? ME : OTHER;
    const m = store.current!;
    let list = m.get(key);
    if (!list) m.set(key, (list = []));
    const last = list[list.length - 1];
    if (last && (t <= last.t || distKm(last.lat, last.lon, lat, lon) * 1000 < rule.minM)) return false;
    list.push({ lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6, t });
    const cut = t - rule.keepMs;
    let drop = Math.max(0, list.length - rule.max);
    while (drop < list.length && list[drop].t < cut) drop++;
    if (drop) list.splice(0, drop);
    return true;
  }, []);

  useEffect(() => {
    if (!fix || fix.accuracy > 100) return; // 오차가 큰 위치는 경로를 튀게 하므로 버린다
    if (push('me', fix.lat, fix.lon, fix.time || Date.now())) {
      try { localStorage.setItem(STORE_KEY, JSON.stringify(store.current!.get('me'))); } catch { /* 저장 공간 부족 — 화면에는 그대로 그린다 */ }
      setVersion(v => v + 1);
    }
  }, [fix, push]);

  useEffect(() => {
    const now = Date.now();
    let changed = false;
    for (const t of targets) changed = push(`t:${t.id}`, t.latitude, t.longitude, now) || changed;
    if (changed) setVersion(v => v + 1);
  }, [targets, push]);

  useEffect(() => {
    let changed = false;
    for (const p of positions) changed = push(`p:${p.user_id}`, p.lat, p.lon, p.t) || changed;
    if (changed) setVersion(v => v + 1);
  }, [positions, push]);

  const get = useCallback((key: string) => store.current!.get(key) || [], []);
  const clear = useCallback((key: string) => {
    store.current!.set(key, []);
    if (key === 'me') { try { localStorage.removeItem(STORE_KEY); } catch { /* 무시 */ } }
    setVersion(v => v + 1);
  }, []);
  return { get, clear, version };
}

export const clock = (t: number) => {
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

export function trailLengthKm(pts: TrailPt[]): number {
  let km = 0;
  for (let i = 1; i < pts.length; i++) km += distKm(pts[i - 1].lat, pts[i - 1].lon, pts[i].lat, pts[i].lon);
  return km;
}

/** 시각 표시를 붙일 점: 처음·끝과 그 사이를 일정 시간 간격으로 (최대 12개 안팎). */
export function trailTicks(pts: TrailPt[]): TrailPt[] {
  if (pts.length < 2) return pts.slice();
  const first = pts[0], last = pts[pts.length - 1];
  const span = last.t - first.t;
  const step = ([1, 2, 5, 10, 15, 30, 60, 120, 240].find(m => span / (m * 60_000) <= 10) ?? 480) * 60_000;
  const out = [first];
  let next = Math.floor(first.t / step) * step + step;
  for (const p of pts) {
    if (p.t >= next && p !== first && p !== last) {
      out.push(p);
      next = Math.floor(p.t / step) * step + step;
    }
  }
  // 끝점 바로 앞 눈금이 끝점과 너무 붙으면 겹치므로 뺀다
  if (out.length > 1 && last.t - out[out.length - 1].t < step / 3) out.pop();
  out.push(last);
  return out;
}
