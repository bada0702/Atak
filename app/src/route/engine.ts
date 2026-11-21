/**
 * 도로 경로 탐색 (도보 · 차량) — 단말에서, 지도 벡터 타일(OpenMapTiles transportation 층)로 계산한다.
 *
 * 외부 길찾기 서비스는 쓰지 않는다: 내 위치·표적 위치가 밖으로 나가고, 통신이 없으면 쓸 수 없다.
 * 타일은 게이트웨이 /tiles/vector 로 받는다 (서비스 워커가 오프라인 지도·최근 본 타일에서 먼저 준다).
 *
 * 1. 출발·도착을 덮는 범위(+여유)의 타일을 받는다. 멀면 타일 수를 맞추려고 확대 단계를 낮춘다
 *    (낮은 단계에는 골목·보행로가 빠지므로 결과에 단계를 알린다).
 * 2. 선을 타일 경계에서 잘라 이웃 타일과 같은 점에서 만나게 하고, 꼭짓점을 격자에 맞춰 교차로를 잇는다.
 * 3. 출발·도착을 가장 가까운 '쓸 수 있는' 도로 위 점에 붙이고 A* 로 시간이 가장 짧은 길을 찾는다.
 * 4. 도로 이름(transportation_name 층)·등급이 바뀌는 곳에서 회전 안내를 만든다.
 */
import { decodeLines, type DecodedLayer } from './mvt';

export type Mode = 'walk' | 'drive';
export type LngLat = [number, number];
export type Turn = 'depart' | 'straight' | 'slight-left' | 'slight-right' | 'left' | 'right' | 'uturn' | 'arrive';

export interface RouteStep {
  turn: Turn;
  text: string;
  /** 이 안내 다음 구간의 길이(m) */
  dist: number;
  /** 안내 지점 */
  at: LngLat;
  /** 경로 시작부터 이 지점까지 거리(m) */
  from: number;
}

export interface RouteResult {
  mode: Mode;
  coords: LngLat[];
  /** 도로 구간 길이(m) */
  dist: number;
  /** 예상 시간(초), 도로 밖 직선 구간 포함 */
  time: number;
  steps: RouteStep[];
  /** 출발점 → 도로, 도로 → 도착점 직선 거리(m) */
  offStart: number;
  offEnd: number;
  start: LngLat;
  end: LngLat;
}

export interface RouteResponse {
  routes: Partial<Record<Mode, RouteResult>>;
  errors: Partial<Record<Mode, string>>;
  zoom: number;
  tiles: number;
  missing: number;
  /** 직선 거리(m) */
  straight: number;
}

export type TileFetcher = (z: number, x: number, y: number) => Promise<Uint8Array | null>;

// ── 도로 규칙 ──
const NO_ROUTE = new Set(['rail', 'transit', 'ferry', 'aerialway', 'raceway', 'busway']);
const DRIVE_KMH: Record<string, number> = {
  motorway: 90, trunk: 70, primary: 55, secondary: 45, tertiary: 40, minor: 30, service: 15, track: 12,
};
const FOOT_ONLY = new Set(['footway', 'pedestrian', 'path', 'steps', 'cycleway', 'bridleway', 'corridor']);
const WALK_MS = 4.5 / 3.6;
const STEPS_MS = 2 / 3.6;
/** 도로 밖(도로까지·도로에서 표적까지) 이동 속도 m/s */
const OFF_MS: Record<Mode, number> = { walk: 3 / 3.6, drive: 3 / 3.6 };
const MAX_MS: Record<Mode, number> = { walk: WALK_MS, drive: 90 / 3.6 };

const CLASS_KO: Record<string, string> = {
  motorway: '고속도로', trunk: '자동차 전용·간선도로', primary: '주요 도로', secondary: '지방도', tertiary: '지선 도로',
  minor: '이면도로', service: '진입로', track: '비포장로', path: '보행로', pier: '부두',
};
const SUB_KO: Record<string, string> = { footway: '보도', steps: '계단', cycleway: '자전거길', pedestrian: '보행자 도로', path: '오솔길' };
/** 실제 이름이 아닌 등급 이름 (안내에서 지나가는 구간으로 본다) */
const GENERIC = new Set([...Object.values(CLASS_KO), ...Object.values(SUB_KO), '도로']);

export const MAX_TILES = 150;
const Q = 2; // 꼭짓점 격자 (타일 단위, z14 에서 약 1m) — 같은 교차로를 같은 노드로

// 엣지 통행 비트
const W = 1, D_FWD = 2, D_BWD = 4, STEPS = 8;

interface Graph {
  lon: number[]; lat: number[];
  adj: number[][];
  ea: number[]; eb: number[]; elen: number[]; eflag: number[]; ekmh: number[]; eroad: number[];
  roads: string[];
}

// ── 좌표 ──
const toLon = (gx: number, world: number) => (gx / world) * 360 - 180;
const toLat = (gy: number, world: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * gy) / world))) * 180) / Math.PI;
const lon2tile = (lon: number, z: number) => Math.floor(((lon + 180) / 360) * 2 ** z);
const lat2tile = (lat: number, z: number) => {
  const r = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
};

export function meters(a: LngLat, b: LngLat): number {
  const p1 = (a[1] * Math.PI) / 180, p2 = (b[1] * Math.PI) / 180;
  const dp = p2 - p1, dl = ((b[0] - a[0]) * Math.PI) / 180;
  const h = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearing(a: LngLat, b: LngLat): number {
  const p1 = (a[1] * Math.PI) / 180, p2 = (b[1] * Math.PI) / 180, dl = ((b[0] - a[0]) * Math.PI) / 180;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

/** 출발·도착을 덮는 타일 범위와 확대 단계 (타일 수 MAX_TILES 이하가 되는 가장 높은 단계) */
export function tileRange(a: LngLat, b: LngLat) {
  const span = meters(a, b);
  const padM = Math.max(1500, span * 0.25);
  const midLat = (a[1] + b[1]) / 2;
  const dLat = padM / 111_320, dLon = padM / (111_320 * Math.max(0.2, Math.cos((midLat * Math.PI) / 180)));
  const w = Math.min(a[0], b[0]) - dLon, e = Math.max(a[0], b[0]) + dLon;
  const s = Math.min(a[1], b[1]) - dLat, n = Math.max(a[1], b[1]) + dLat;
  for (let z = 14; z >= 10; z--) {
    const x0 = lon2tile(w, z), x1 = lon2tile(e, z), y0 = lat2tile(n, z), y1 = lat2tile(s, z);
    const count = (x1 - x0 + 1) * (y1 - y0 + 1);
    if (count <= MAX_TILES) return { z, x0, x1, y0, y1, count };
  }
  return null;
}

// ── 선 자르기 (타일 경계에서 이웃 타일과 같은 점으로) ──
function clipLine(line: [number, number][], ext: number): [number, number][][] {
  const out: [number, number][][] = [];
  let cur: [number, number][] = [];
  const inside = (p: [number, number]) => p[0] >= 0 && p[0] <= ext && p[1] >= 0 && p[1] <= ext;
  for (let i = 0; i + 1 < line.length; i++) {
    const seg = clipSeg(line[i], line[i + 1], ext);
    if (!seg) { if (cur.length > 1) out.push(cur); cur = []; continue; }
    const [p, q] = seg;
    if (!cur.length) cur.push(p);
    else {
      const last = cur[cur.length - 1];
      if (last[0] !== p[0] || last[1] !== p[1]) { if (cur.length > 1) out.push(cur); cur = [p]; }
    }
    cur.push(q);
    if (!inside(line[i + 1])) { if (cur.length > 1) out.push(cur); cur = []; }
  }
  if (cur.length > 1) out.push(cur);
  return out;
}

/** Liang–Barsky */
function clipSeg(a: [number, number], b: [number, number], ext: number): [[number, number], [number, number]] | null {
  let t0 = 0, t1 = 1;
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const pq: [number, number][] = [[-dx, a[0]], [dx, ext - a[0]], [-dy, a[1]], [dy, ext - a[1]]];
  for (const [p, q] of pq) {
    if (p === 0) { if (q < 0) return null; continue; }
    const t = q / p;
    if (p < 0) { if (t > t1) return null; if (t > t0) t0 = t; }
    else { if (t < t0) return null; if (t < t1) t1 = t; }
  }
  return [[a[0] + t0 * dx, a[1] + t0 * dy], [a[0] + t1 * dx, a[1] + t1 * dy]];
}

// ── 도로 이름 붙이기: 같은 타일 transportation_name 선 중 가까운 같은 등급 ──
function nameIndex(layer: DecodedLayer | undefined) {
  const CELL = 64;
  const grid = new Map<string, { a: [number, number]; b: [number, number]; cls: string; name: string }[]>();
  for (const f of layer?.features ?? []) {
    const name = String(f.props['name:ko'] || f.props.name || (f.props.ref ? `${f.props.ref}번 도로` : ''));
    if (!name) continue;
    for (const l of f.lines) {
      for (let i = 0; i + 1 < l.length; i++) {
        const a = l[i], b = l[i + 1];
        for (let cx = Math.floor(Math.min(a[0], b[0]) / CELL); cx <= Math.floor(Math.max(a[0], b[0]) / CELL); cx++) {
          for (let cy = Math.floor(Math.min(a[1], b[1]) / CELL); cy <= Math.floor(Math.max(a[1], b[1]) / CELL); cy++) {
            const k = `${cx},${cy}`;
            (grid.get(k) ?? grid.set(k, []).get(k)!).push({ a, b, cls: String(f.props.class || ''), name });
          }
        }
      }
    }
  }
  return (p: [number, number], cls: string): string => {
    const list = grid.get(`${Math.floor(p[0] / CELL)},${Math.floor(p[1] / CELL)}`);
    let best = '', bestD = 8 * 8;
    for (const s of list ?? []) {
      if (s.cls !== cls) continue;
      const d = segDist2(p, s.a, s.b);
      if (d < bestD) { bestD = d; best = s.name; }
    }
    return best;
  };
}

function segDist2(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L)) : 0;
  const x = a[0] + t * dx - p[0], y = a[1] + t * dy - p[1];
  return x * x + y * y;
}

// ── 그래프 ──
export function buildGraph(tiles: { z: number; x: number; y: number; layers: DecodedLayer[] }[]): Graph {
  const g: Graph = { lon: [], lat: [], adj: [], ea: [], eb: [], elen: [], eflag: [], ekmh: [], eroad: [], roads: [] };
  const nodeOf = new Map<string, number>();
  const roadOf = new Map<string, number>();
  const road = (label: string) => {
    let i = roadOf.get(label);
    if (i == null) { i = g.roads.length; g.roads.push(label); roadOf.set(label, i); }
    return i;
  };
  for (const t of tiles) {
    const tr = t.layers.find(l => l.name === 'transportation');
    if (!tr) continue;
    const ext = tr.extent, world = ext * 2 ** t.z;
    const nameAt = nameIndex(t.layers.find(l => l.name === 'transportation_name'));
    const node = (p: [number, number]) => {
      const gx = t.x * ext + p[0], gy = t.y * ext + p[1];
      const k = `${Math.round(gx / Q)},${Math.round(gy / Q)}`;
      let id = nodeOf.get(k);
      if (id == null) {
        id = g.lon.length;
        g.lon.push(toLon(gx, world)); g.lat.push(toLat(gy, world)); g.adj.push([]);
        nodeOf.set(k, id);
      }
      return id;
    };
    for (const f of tr.features) {
      const cls = String(f.props.class || ''), sub = String(f.props.subclass || '');
      if (NO_ROUTE.has(cls)) continue;
      const foot = String(f.props.foot ?? ''), ramp = Number(f.props.ramp || 0) === 1;
      const oneway = Number(f.props.oneway || 0);
      let flag = 0;
      const walkable = foot === 'no' ? false : (foot === 'yes' || foot === 'designated') ? true
        : !(cls === 'motorway' || cls === 'trunk' || ramp);
      if (walkable) flag |= W;
      if (sub === 'steps') flag |= STEPS;
      const kmh = ramp ? 40 : DRIVE_KMH[cls];
      if (kmh && !FOOT_ONLY.has(sub)) {
        if (oneway !== -1) flag |= D_FWD;
        if (oneway !== 1) flag |= D_BWD;
      }
      if (!flag) continue;
      const mid = f.lines[0][Math.floor(f.lines[0].length / 2)];
      const label = nameAt(mid, cls) || SUB_KO[sub] || CLASS_KO[cls] || '도로';
      const ri = road(label);
      for (const raw of f.lines) {
        for (const line of clipLine(raw, ext)) {
          let prev = node(line[0]);
          for (let i = 1; i < line.length; i++) {
            const cur = node(line[i]);
            if (cur === prev) continue;
            const len = meters([g.lon[prev], g.lat[prev]], [g.lon[cur], g.lat[cur]]);
            const e = g.ea.length;
            g.ea.push(prev); g.eb.push(cur); g.elen.push(len); g.eflag.push(flag); g.ekmh.push(kmh || 0); g.eroad.push(ri);
            g.adj[prev].push(e); g.adj[cur].push(e);
            prev = cur;
          }
        }
      }
    }
  }
  heal(g);
  return g;
}

/** 엣지 e 를 t(0..1) 지점에서 나눠 그 자리 노드를 돌려준다 (같은 성질의 엣지 둘) */
function splitEdge(g: Graph, e: number, t: number): number {
  const a = g.ea[e], b = g.eb[e];
  if (t <= 0.001) return a;
  if (t >= 0.999) return b;
  const n = g.lon.length;
  g.lon.push(g.lon[a] + (g.lon[b] - g.lon[a]) * t); g.lat.push(g.lat[a] + (g.lat[b] - g.lat[a]) * t); g.adj.push([]);
  // 원래 엣지는 a→n 으로 줄이고, n→b 를 새로 단다
  g.adj[b] = g.adj[b].filter(x => x !== e);
  g.eb[e] = n; g.elen[e] = meters([g.lon[a], g.lat[a]], [g.lon[n], g.lat[n]]);
  g.adj[n].push(e);
  addEdge(g, n, b, g.eflag[e], g.ekmh[e], g.eroad[e]);
  return n;
}

function addEdge(g: Graph, a: number, b: number, flag: number, kmh: number, road: number): number {
  const e = g.ea.length;
  g.ea.push(a); g.eb.push(b); g.elen.push(meters([g.lon[a], g.lat[a]], [g.lon[b], g.lat[b]]));
  g.eflag.push(flag); g.ekmh.push(kmh); g.eroad.push(road);
  g.adj[a].push(e); g.adj[b].push(e);
  return e;
}

/** 점에서 엣지까지: [거리²(경도 보정한 도 단위), t] */
function projEdge(g: Graph, e: number, px: number, py: number, kx: number): [number, number] {
  const a = g.ea[e], b = g.eb[e];
  const ax = (g.lon[a] - px) * kx, ay = g.lat[a] - py, bx = (g.lon[b] - px) * kx, by = g.lat[b] - py;
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
  const x = ax + t * dx, y = ay + t * dy;
  return [x * x + y * y, t];
}

const HEAL_M = 6;
/**
 * 끊긴 끝점 잇기: 타일 단순화·경계 때문에 몇 m 어긋나거나, 보행로 끝이 도로 중간에 닿았는데 꼭짓점을 공유하지 않는 곳.
 * 막다른 끝점에서 HEAL_M 안의 다른 엣지 위 가장 가까운 점으로 짧은 연결 엣지를 단다.
 * (고가·지하 교차는 끝점이 아니므로 잇지 않는다)
 */
function heal(g: Graph) {
  if (!g.lon.length) return;
  const CELL = 0.0002; // 약 20m
  const grid = new Map<string, number[]>();
  const E = g.ea.length;
  for (let e = 0; e < E; e++) {
    const a = g.ea[e], b = g.eb[e];
    for (let cx = Math.floor(Math.min(g.lon[a], g.lon[b]) / CELL); cx <= Math.floor(Math.max(g.lon[a], g.lon[b]) / CELL); cx++) {
      for (let cy = Math.floor(Math.min(g.lat[a], g.lat[b]) / CELL); cy <= Math.floor(Math.max(g.lat[a], g.lat[b]) / CELL); cy++) {
        const k = `${cx},${cy}`;
        (grid.get(k) ?? grid.set(k, []).get(k)!).push(e);
      }
    }
  }
  const kx = Math.cos((g.lat[0] * Math.PI) / 180);
  const lim = (HEAL_M / 111_320) ** 2;
  const N = g.lon.length;
  for (let n = 0; n < N; n++) {
    if (g.adj[n].length !== 1) continue;
    const own = g.adj[n][0];
    const cx = Math.floor(g.lon[n] / CELL), cy = Math.floor(g.lat[n] / CELL);
    let best = -1, bestD = lim, bestT = 0;
    for (let ix = cx - 1; ix <= cx + 1; ix++) {
      for (let iy = cy - 1; iy <= cy + 1; iy++) {
        for (const e of grid.get(`${ix},${iy}`) ?? []) {
          if (e === own || g.ea[e] === n || g.eb[e] === n) continue;
          const [d, t] = projEdge(g, e, g.lon[n], g.lat[n], kx);
          if (d < bestD) { bestD = d; best = e; bestT = t; }
        }
      }
    }
    if (best < 0) continue;
    const ownFlag = g.eflag[own], bestFlag = g.eflag[best];
    const driveBoth = (ownFlag & (D_FWD | D_BWD)) && (bestFlag & (D_FWD | D_BWD));
    const flag = (ownFlag & bestFlag & W) | (driveBoth ? D_FWD | D_BWD : 0);
    if (!flag) continue;
    const m = splitEdge(g, best, bestT);
    if (m === n) continue;
    addEdge(g, n, m, flag, Math.min(g.ekmh[own] || 15, g.ekmh[best] || 15), g.eroad[own]);
  }
}

/** 엣지 e 를 노드 from 에서 출발해 지날 수 있으면 걸리는 시간(초), 아니면 -1 */
function cost(g: Graph, e: number, from: number, mode: Mode): number {
  const f = g.eflag[e];
  if (mode === 'walk') return f & W ? g.elen[e] / (f & STEPS ? STEPS_MS : WALK_MS) : -1;
  const fwd = g.ea[e] === from;
  if (!(f & (fwd ? D_FWD : D_BWD))) return -1;
  return g.elen[e] / (g.ekmh[e] / 3.6);
}

const usable = (g: Graph, e: number, mode: Mode) => (mode === 'walk' ? (g.eflag[e] & W) !== 0 : (g.eflag[e] & (D_FWD | D_BWD)) !== 0);

/** 방식별 연결 성분 번호 (출발·도착이 같은 도로망에 있도록 고르기 위해) */
function components(g: Graph, mode: Mode): Int32Array {
  const comp = new Int32Array(g.lon.length).fill(-1);
  let c = 0;
  for (let s0 = 0; s0 < g.lon.length; s0++) {
    if (comp[s0] >= 0) continue;
    comp[s0] = c;
    const st = [s0];
    while (st.length) {
      const u = st.pop()!;
      for (const e of g.adj[u]) {
        if (!usable(g, e, mode)) continue;
        const v = g.ea[e] === u ? g.eb[e] : g.ea[e];
        if (comp[v] < 0) { comp[v] = c; st.push(v); }
      }
    }
    c++;
  }
  return comp;
}

interface Cand { e: number; t: number; off: number; comp: number }
/** 점에서 가까운 쓸 수 있는 엣지 후보: 성분마다 가장 가까운 것, 최대 k 개, 가장 가까운 것 + 300m 안 */
function candidates(g: Graph, p: LngLat, mode: Mode, comp: Int32Array, k = 8): Cand[] {
  const kx = Math.cos((p[1] * Math.PI) / 180);
  const all: { e: number; d: number; t: number; off: number; score: number }[] = [];
  for (let e = 0; e < g.ea.length; e++) {
    if (!usable(g, e, mode)) continue;
    const [d, t] = projEdge(g, e, p[0], p[1], kx);
    // 거리가 비슷하면 진입로·비포장로(15km/h 이하)보다 일반 도로에 붙인다
    const pen = g.ekmh[e] > 0 && g.ekmh[e] <= 15 ? 15 : 0;
    all.push({ e, d, t, off: Math.sqrt(d) * 111_320, score: Math.sqrt(d) * 111_320 + pen });
  }
  all.sort((a, b) => a.score - b.score);
  const out: Cand[] = [];
  const seen = new Set<number>();
  for (const c of all) {
    const off = c.off;
    if (out.length && off > out[0].off + 300) break;
    const cc = comp[g.ea[c.e]];
    if (seen.has(cc)) continue;
    seen.add(cc);
    out.push({ e: c.e, t: c.t, off, comp: cc });
    if (out.length >= k) break;
  }
  return out;
}

/** 출발·도착을 같은 성분의 도로에 붙인다: 두 직선 거리 합이 가장 작은 조합 */
function snapPair(g: Graph, from: LngLat, to: LngLat, mode: Mode): { s: number; t: number; offS: number; offT: number } | null {
  const comp = components(g, mode);
  const cs = candidates(g, from, mode, comp), ct = candidates(g, to, mode, comp);
  let best: [Cand, Cand] | null = null, bestCost = Infinity;
  for (const a of cs) {
    for (const b of ct) {
      if (a.comp !== b.comp) continue;
      if (a.off + b.off < bestCost) { bestCost = a.off + b.off; best = [a, b]; }
    }
  }
  if (!best) return null;
  const [a, b] = best;
  if (a.e === b.e) {
    // 같은 엣지: 뒤쪽 점부터 나눈다 (splitEdge 는 원래 엣지를 앞쪽 a→n 으로 줄인다)
    const [first, second] = a.t <= b.t ? [a, b] : [b, a];
    const n2 = splitEdge(g, first.e, second.t);
    const n1 = splitEdge(g, first.e, second.t > 0 ? first.t / second.t : 0);
    return a.t <= b.t ? { s: n1, t: n2, offS: a.off, offT: b.off } : { s: n2, t: n1, offS: a.off, offT: b.off };
  }
  return { s: splitEdge(g, a.e, a.t), t: splitEdge(g, b.e, b.t), offS: a.off, offT: b.off };
}

/** A* (시간 기준). 엣지 목록을 돌려준다 */
function astar(g: Graph, s: number, t: number, mode: Mode): { edges: number[]; nodes: number[] } | null {
  const N = g.lon.length;
  const dist = new Float64Array(N).fill(Infinity);
  const prevE = new Int32Array(N).fill(-1);
  const done = new Uint8Array(N);
  const goal: LngLat = [g.lon[t], g.lat[t]];
  const h = (n: number) => meters([g.lon[n], g.lat[n]], goal) / MAX_MS[mode];
  const heap: [number, number][] = [];
  const push = (f: number, n: number) => {
    heap.push([f, n]);
    let i = heap.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]]; i = m;
      }
    }
    return top;
  };
  dist[s] = 0;
  push(h(s), s);
  let expanded = 0;
  while (heap.length) {
    const [, u] = pop();
    if (done[u]) continue;
    done[u] = 1;
    if (u === t) break;
    if (++expanded > 3_000_000) return null;
    for (const e of g.adj[u]) {
      const c = cost(g, e, u, mode);
      if (c < 0) continue;
      const v = g.ea[e] === u ? g.eb[e] : g.ea[e];
      const nd = dist[u] + c;
      if (nd < dist[v]) { dist[v] = nd; prevE[v] = e; push(nd + h(v), v); }
    }
  }
  if (!Number.isFinite(dist[t])) return null;
  const edges: number[] = [], nodes: number[] = [t];
  for (let v = t; v !== s;) {
    const e = prevE[v];
    edges.push(e);
    v = g.ea[e] === v ? g.eb[e] : g.ea[e];
    nodes.push(v);
  }
  return { edges: edges.reverse(), nodes: nodes.reverse() };
}

// ── 안내 ──
const TURN_KO: Record<Turn, string> = {
  depart: '출발', straight: '직진', 'slight-left': '왼쪽 방향', 'slight-right': '오른쪽 방향',
  left: '좌회전', right: '우회전', uturn: '유턴', arrive: '도착',
};
const CARD = ['북', '북동', '동', '남동', '남', '남서', '서', '북서'];
/** 조사 '로/으로': 받침이 없거나 ㄹ 받침이면 '로' */
function ro(word: string): string {
  const c = word.charCodeAt(word.length - 1) - 0xac00;
  if (c < 0 || c > 11171) return '(으)로';
  const jong = c % 28;
  return jong === 0 || jong === 8 ? '로' : '으로';
}

function turnOf(b1: number, b2: number): Turn {
  const d = ((b2 - b1 + 540) % 360) - 180;
  const a = Math.abs(d);
  if (a < 25) return 'straight';
  if (a < 60) return d > 0 ? 'slight-right' : 'slight-left';
  if (a < 150) return d > 0 ? 'right' : 'left';
  return 'uturn';
}

/** 경로의 i 번째 점에서 앞(dir=1)·뒤(dir=-1)로 약 len m 떨어진 점까지의 방위 */
function headingAt(coords: LngLat[], i: number, dir: 1 | -1, len = 25): number {
  let j = i, acc = 0;
  while (j + dir >= 0 && j + dir < coords.length && acc < len) { acc += meters(coords[j], coords[j + dir]); j += dir; }
  return dir === 1 ? bearing(coords[i], coords[j]) : bearing(coords[j], coords[i]);
}

function buildSteps(g: Graph, path: { edges: number[]; nodes: number[] }, offEnd: number): { coords: LngLat[]; steps: RouteStep[]; dist: number } {
  const coords: LngLat[] = path.nodes.map(n => [g.lon[n], g.lat[n]]);
  // 같은 도로가 이어지는 구간으로 묶는다
  const groups: { road: number; i0: number; i1: number; len: number }[] = [];
  path.edges.forEach((e, k) => {
    const r = g.eroad[e], last = groups[groups.length - 1];
    if (last && last.road === r) { last.i1 = k + 1; last.len += g.elen[e]; }
    else groups.push({ road: r, i0: k, i1: k + 1, len: g.elen[e] });
  });
  // 안내가 잘게 쪼개지지 않게 앞 구간에 합친다:
  //  - 같은 도로 사이에 끼인 짧은 구간(150m 미만, 예: 여의대로 → 국제금융로 90m → 여의대로)
  //  - 30m 미만 연결 구간
  //  - 이름 없는 구간(지방도·진입로 등)을 직진으로 지나기만 할 때
  const turnAt = (i0: number) => turnOf(headingAt(coords, i0, -1), headingAt(coords, i0, 1));
  for (let changed = true; changed;) {
    changed = false;
    for (let k = 1; k < groups.length; k++) {
      const cur = groups[k], prev = groups[k - 1], next = groups[k + 1];
      const sameRoad = cur.road === prev.road;
      const sandwich = !!next && next.road === prev.road && cur.len < 150;
      const tiny = !!next && cur.len < 30;
      const genericPass = !!next && GENERIC.has(g.roads[cur.road]) && turnAt(cur.i0) === 'straight' && turnAt(next.i0) === 'straight';
      if (sameRoad || sandwich || tiny || genericPass) {
        prev.i1 = cur.i1; prev.len += cur.len; groups.splice(k, 1);
        changed = true;
        break;
      }
    }
  }
  // 출발 구간이 30m 미만이면 다음 도로에서 출발하는 것으로 본다
  if (groups.length > 1 && groups[0].len < 30) {
    groups[1].i0 = groups[0].i0; groups[1].len += groups[0].len; groups.shift();
  }
  const steps: RouteStep[] = [];
  let from = 0;
  groups.forEach((gr, k) => {
    const name = g.roads[gr.road];
    if (k === 0) {
      const h = headingAt(coords, gr.i0, 1);
      steps.push({ turn: 'depart', text: `${CARD[Math.round(h / 45) % 8]}쪽 ${name}${ro(name)} 출발`, dist: gr.len, at: coords[gr.i0], from });
    } else {
      const turn = turnOf(headingAt(coords, gr.i0, -1), headingAt(coords, gr.i0, 1));
      steps.push({ turn, text: turn === 'straight' ? `${name}${ro(name)} 계속 직진` : `${TURN_KO[turn]} 후 ${name}`, dist: gr.len, at: coords[gr.i0], from });
    }
    from += gr.len;
  });
  steps.push({
    turn: 'arrive', at: coords[coords.length - 1], from, dist: offEnd,
    text: offEnd > 30 ? `도로 끝 — 목표까지 직선 ${fmtM(offEnd)}` : '목표 도착',
  });
  return { coords, steps, dist: from };
}

export const fmtM = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(m >= 10_000 ? 0 : 1)}km` : `${Math.round(m / 10) * 10}m`);

// ── 전체 ──
export async function route(from: LngLat, to: LngLat, modes: Mode[], fetchTile: TileFetcher): Promise<RouteResponse> {
  const straight = meters(from, to);
  const range = tileRange(from, to);
  if (!range) {
    return { routes: {}, errors: Object.fromEntries(modes.map(m => [m, '너무 멉니다 (도로 경로 계산 범위를 넘음)'])), zoom: 0, tiles: 0, missing: 0, straight };
  }
  const jobs: { x: number; y: number }[] = [];
  for (let x = range.x0; x <= range.x1; x++) for (let y = range.y0; y <= range.y1; y++) jobs.push({ x, y });
  const tiles: { z: number; x: number; y: number; layers: DecodedLayer[] }[] = [];
  let missing = 0, next = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (next < jobs.length) {
      const j = jobs[next++];
      const buf = await fetchTile(range.z, j.x, j.y).catch(() => null);
      if (buf === null) { missing++; continue; }
      if (buf.length) tiles.push({ z: range.z, x: j.x, y: j.y, layers: decodeLines(buf, ['transportation', 'transportation_name']) });
    }
  }));
  const base = buildGraph(tiles);
  const res: RouteResponse = { routes: {}, errors: {}, zoom: range.z, tiles: jobs.length, missing, straight };
  for (const mode of modes) {
    // snap 이 엣지를 나누므로 방식마다 그래프를 얕게 복사한다
    const g: Graph = {
      lon: base.lon.slice(), lat: base.lat.slice(), adj: base.adj.map(a => a.slice()), ea: base.ea.slice(), eb: base.eb.slice(),
      elen: base.elen.slice(), eflag: base.eflag.slice(), ekmh: base.ekmh.slice(), eroad: base.eroad, roads: base.roads,
    };
    const sp = snapPair(g, from, to, mode);
    if (!sp) { res.errors[mode] = missing ? '이 지역 지도가 없습니다 (오프라인 지도를 받아 두세요)' : '출발지와 목표를 잇는 도로가 없습니다'; continue; }
    if (sp.offT > 5000) { res.errors[mode] = `목표가 도로에서 ${fmtM(sp.offT)} 떨어져 있습니다`; continue; }
    const path = sp.s === sp.t ? { edges: [], nodes: [sp.s] } : astar(g, sp.s, sp.t, mode);
    if (!path) { res.errors[mode] = '이어진 도로를 찾지 못했습니다'; continue; }
    const built = buildSteps(g, path, sp.offT);
    let time = (sp.offS + sp.offT) / OFF_MS[mode];
    path.edges.forEach((e, k) => { time += cost(g, e, path.nodes[k], mode); });
    res.routes[mode] = { mode, ...built, time, offStart: sp.offS, offEnd: sp.offT, start: from, end: to };
  }
  return res;
}
