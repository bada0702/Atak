/// <reference lib="webworker" />
/**
 * 경로 계산 작업 스레드: 타일 해석과 탐색이 화면을 멈추지 않게 한다.
 * 타일은 브라우저 저장소(오프라인 지도 · 최근 본 타일)에서 먼저 찾고, 없을 때만 게이트웨이에서 받는다.
 */
import { route, type LngLat, type Mode, type RouteResponse } from './engine';

export interface RouteRequest { id: number; from: LngLat; to: LngLat; modes: Mode[]; token: string; origin: string }
export type RouteReply = { id: number; res: RouteResponse } | { id: number; error: string };

const MEM_MAX = 400;
const mem = new Map<string, Uint8Array>();

async function plain(buf: ArrayBuffer): Promise<Uint8Array> {
  const u = new Uint8Array(buf);
  if (u[0] === 0x1f && u[1] === 0x8b) {
    const stream = new Blob([u]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return u;
}

async function fetchTile(origin: string, token: string, z: number, x: number, y: number): Promise<Uint8Array | null> {
  const key = `${z}/${x}/${y}`;
  const hit = mem.get(key);
  if (hit) return hit;
  const url = `${origin}/tiles/vector/${key}`;
  let res: Response | undefined;
  try { res = await caches.match(url); } catch { /* 저장소를 못 쓰는 환경 */ }
  if (!res) {
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    } catch {
      return null; // 통신 없음 + 저장본 없음
    }
  }
  if (res.status === 204) return remember(key, new Uint8Array(0));
  if (!res.ok) return null;
  return remember(key, await plain(await res.arrayBuffer()));
}

function remember(key: string, buf: Uint8Array) {
  mem.set(key, buf);
  if (mem.size > MEM_MAX) mem.delete(mem.keys().next().value as string);
  return buf;
}

self.onmessage = async (ev: MessageEvent<RouteRequest>) => {
  const { id, from, to, modes, token, origin } = ev.data;
  try {
    const res = await route(from, to, modes, (z, x, y) => fetchTile(origin, token, z, x, y));
    (self as unknown as DedicatedWorkerGlobalScope).postMessage({ id, res } satisfies RouteReply);
  } catch (e) {
    (self as unknown as DedicatedWorkerGlobalScope).postMessage({ id, error: e instanceof Error ? e.message : String(e) } satisfies RouteReply);
  }
};
