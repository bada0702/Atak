// 이동궤적(지나온 길) 기록. 단말에서 본 위치를 시간과 함께 쌓는다.
// - 'me'      : 내 GPS. 단말에 저장해 앱을 다시 열어도 24시간치가 남는다
// - 't:<id>'  : ATHENA 표적, 'p:<id>' : 팀원. 앱이 켜져 있는 동안 본 것만 (최근 6시간)
// 내 궤적은 게이트웨이가 위치 보고로 DB 에 따로 쌓는다(기본 30일). 앱을 열면 받아 와 단말 기록과 합친다.
// 일정 거리 이상 움직였을 때만 점을 더해 저대역·저장 공간을 아낀다.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { distKm, type Fix } from '../geo';

/** alt: 고도(m), sog: 대지속력(m/s), cog: 대지침로(°) — 게이트웨이 DB 기록에만 있다 */
export interface TrailPt { lat: number; lon: number; t: number; alt?: number | null; sog?: number | null; cog?: number | null }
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

function saveMe(list: TrailPt[]) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(list)); } catch { /* 저장 공간 부족 — 화면에는 그대로 그린다 */ }
}

export function useTrails(
  token: string,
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

  // 게이트웨이 DB 의 내 궤적(다른 단말·브라우저에서 보고한 것 포함)을 단말 기록과 시각 순으로 합친다
  useEffect(() => {
    let alive = true;
    api<TrailPt[]>(token, `/api/me/trail?hours=${ME.keepMs / 3600_000}`).then(server => {
      if (!alive || !Array.isArray(server) || !server.length) return;
      const byT = new Map<number, TrailPt>();
      for (const p of [...server, ...(store.current!.get('me') || [])]) byT.set(p.t, p);
      const cut = Date.now() - ME.keepMs;
      const merged = [...byT.values()].filter(p => p.t >= cut).sort((a, b) => a.t - b.t).slice(-ME.max);
      store.current!.set('me', merged);
      saveMe(merged);
      setVersion(v => v + 1);
    }).catch(() => { /* 통신 불가 — 단말 기록만 그린다 */ });
    return () => { alive = false; };
  }, [token]);

  useEffect(() => {
    if (!fix || fix.accuracy > 100) return; // 오차가 큰 위치는 경로를 튀게 하므로 버린다
    if (push('me', fix.lat, fix.lon, fix.time || Date.now())) {
      saveMe(store.current!.get('me')!);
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
    if (key === 'me') {
      try { localStorage.removeItem(STORE_KEY); } catch { /* 무시 */ }
      api(token, '/api/me/trail', { method: 'DELETE' }).catch(() => { /* 통신 불가 — 서버 기록은 남는다 */ });
    }
    setVersion(v => v + 1);
  }, [token]);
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

// ── 경로추적(지난 궤적) 통계 ──
// 점은 15m 이상 움직였을 때만 쌓이므로, 두 점 사이가 오래 벌어졌다면 그동안 멈춰 있었던(또는 기록이 끊긴) 것이다.
// 그런 구간은 이동거리에는 넣되 이동시간에서는 뺀다.
export const STOP_GAP_MS = 10 * 60_000;

export interface TrailStats { km: number; movingMs: number; spanMs: number }

export function trailStats(pts: TrailPt[]): TrailStats {
  let km = 0, movingMs = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    km += distKm(a.lat, a.lon, b.lat, b.lon);
    if (b.t - a.t <= STOP_GAP_MS) movingMs += b.t - a.t;
  }
  return { km, movingMs, spanMs: pts.length >= 2 ? pts[pts.length - 1].t - pts[0].t : 0 };
}

/** 점들을 key(단말 현지 시각 기준 시·날짜)로 묶어 구간별 통계를 낸다. 구간 경계를 걸친 선분은 끝점 쪽에 넣는다. */
export function groupTrail(pts: TrailPt[], keyOf: (t: number) => number): { key: number; pts: TrailPt[]; stats: TrailStats }[] {
  const out: { key: number; pts: TrailPt[]; stats: TrailStats }[] = [];
  for (let i = 0; i < pts.length; i++) {
    const k = keyOf(pts[i].t);
    let g = out[out.length - 1];
    if (!g || g.key !== k) {
      // 경계를 걸쳐 계속 움직였으면 앞 구간의 마지막 점을 이어 붙여 거리·시간이 빠지지 않게 한다.
      // 오래 끊긴 뒤라면(밤사이 등) 붙이지 않는다 — 일자 하나만 볼 때와 수치가 같아야 한다
      const joined = i > 0 && pts[i].t - pts[i - 1].t <= STOP_GAP_MS;
      out.push((g = { key: k, pts: joined ? [pts[i - 1]] : [], stats: { km: 0, movingMs: 0, spanMs: 0 } }));
    }
    g.pts.push(pts[i]);
  }
  for (const g of out) g.stats = trailStats(g.pts);
  return out;
}

export const hourKey = (t: number) => new Date(t).getHours();
export const dayKey = (t: number) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };

export function fmtDur(ms: number): string {
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m}분` : `${Math.floor(m / 60)}시간 ${m % 60}분`;
}
export const fmtKm = (km: number) => (km < 1 ? `${Math.round(km * 1000)}m` : `${km.toFixed(km < 10 ? 2 : 1)}km`);
