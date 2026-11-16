import { useCallback, useEffect, useRef, useState } from 'react';
import type { LngLat, Mode, RouteResponse, RouteResult, RouteStep } from './engine';
import type { RouteReply, RouteRequest } from './worker';

let worker: Worker | null = null;
let seq = 0;
const waiting = new Map<number, (r: RouteReply) => void>();
function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (ev: MessageEvent<RouteReply>) => {
      waiting.get(ev.data.id)?.(ev.data);
      waiting.delete(ev.data.id);
    };
  }
  return worker;
}

export function requestRoute(token: string, from: LngLat, to: LngLat, modes: Mode[]): Promise<RouteResponse> {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    waiting.set(id, r => ('error' in r ? reject(new Error(r.error)) : resolve(r.res)));
    getWorker().postMessage({ id, from, to, modes, token, origin: location.origin } satisfies RouteRequest);
  });
}

export interface RouteState { res: RouteResponse | null; loading: boolean; error: string | null; from: LngLat | null }

/**
 * 대상(to)이 정해지면 도보·차량 경로를 함께 계산한다. 대상이 100m 이상 움직이면 다시 계산한다.
 * 출발점은 계산하는 순간의 내 위치 (이동 중 갱신은 recompute — 경로 이탈 때 부른다).
 */
export function useRoute(token: string, from: LngLat | null, to: LngLat | null): RouteState & { recompute(): void } {
  const [state, setState] = useState<RouteState>({ res: null, loading: false, error: null, from: null });
  const fromRef = useRef(from);
  fromRef.current = from;
  const toRef = useRef(to);
  toRef.current = to;
  const run = useRef(0);
  const hasFrom = !!from;

  const recompute = useCallback(() => {
    const f = fromRef.current, t = toRef.current;
    if (!f || !t) { setState({ res: null, loading: false, error: null, from: null }); return; }
    const mine = ++run.current;
    setState(s => ({ ...s, loading: true, error: null }));
    requestRoute(token, f, t, ['walk', 'drive'])
      .then(res => { if (mine === run.current) setState({ res, loading: false, error: null, from: f }); })
      .catch(e => { if (mine === run.current) setState(s => ({ ...s, loading: false, error: e instanceof Error ? e.message : String(e) })); });
  }, [token]);

  // 대상이 바뀌거나(약 100m 격자) 내 위치가 처음 잡히면 계산
  const toKey = to ? `${to[0].toFixed(3)},${to[1].toFixed(3)}` : '';
  useEffect(() => { recompute(); }, [toKey, hasFrom, recompute]);
  return { ...state, recompute };
}

// ── 진행 ──
const kxOf = (lat: number) => Math.cos((lat * Math.PI) / 180) * 111_320;

/** 경로의 누적 거리(m) */
export function cumulative(coords: LngLat[]): number[] {
  const out = [0];
  for (let i = 1; i < coords.length; i++) {
    const kx = kxOf(coords[i][1]);
    out.push(out[i - 1] + Math.hypot((coords[i][0] - coords[i - 1][0]) * kx, (coords[i][1] - coords[i - 1][1]) * 111_320));
  }
  return out;
}

export interface Progress {
  /** 경로 시작부터 지나온 거리(m) */
  along: number;
  /** 경로에서 떨어진 거리(m) */
  off: number;
  /** 남은 거리(m, 도로 끝 → 목표 직선 포함) */
  remaining: number;
  /** 다음 안내와 그 지점까지 거리 */
  next: RouteStep | null;
  toNext: number;
  /** 남은 시간(초) — 전체 시간에 남은 비율을 곱한다 */
  eta: number;
}

export function progress(r: RouteResult, cum: number[], p: LngLat): Progress {
  const kx = kxOf(p[1]);
  let best = Infinity, along = 0;
  for (let i = 0; i + 1 < r.coords.length; i++) {
    const a = r.coords[i], b = r.coords[i + 1];
    const ax = (a[0] - p[0]) * kx, ay = (a[1] - p[1]) * 111_320, bx = (b[0] - p[0]) * kx, by = (b[1] - p[1]) * 111_320;
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best) { best = d; along = cum[i] + t * (cum[i + 1] - cum[i]); }
  }
  if (r.coords.length < 2) best = Math.hypot((r.coords[0][0] - p[0]) * kx, (r.coords[0][1] - p[1]) * 111_320);
  const total = cum[cum.length - 1] || 0;
  const next = r.steps.find(s => s.from > along + 5) ?? r.steps[r.steps.length - 1] ?? null;
  const remaining = Math.max(0, total - along) + r.offEnd;
  const all = total + r.offEnd + r.offStart;
  return {
    along, off: best, remaining, next, toNext: next ? Math.max(0, next.from - along) : 0,
    eta: all > 0 ? (r.time * remaining) / all : 0,
  };
}
