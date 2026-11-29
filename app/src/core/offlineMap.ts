/**
 * 오프라인 지도: 고른 지역의 지도 타일을 미리 받아 단말에 둔다.
 *
 * - 받은 타일은 서비스 워커의 자동 캐시(본 곳만, 개수 제한으로 지워짐)와 다른 저장소 OFFLINE_CACHE 에 둔다.
 *   서비스 워커(public/sw.js)는 지도 타일을 이 저장소에서 먼저 찾으므로 통신이 없어도 지도가 그려진다.
 *   앱을 업데이트해도(서비스 워커 VERSION 이 바뀌어도) 이 저장소는 지우지 않는다.
 * - 저장 키는 지도가 요청하는 주소와 같다: `${origin}/tiles/{vector|sat}/{z}/{x}/{y}` (인증은 헤더라 주소에 토큰이 없다).
 * - 받은 지역 목록은 localStorage 에 둔다. 지역을 지우면 다른 지역과 겹치지 않는 타일만 지운다.
 * - 받는 일은 화면과 따로 이 모듈이 맡는다 (설정 화면을 닫아도 앱이 열려 있으면 계속 받는다).
 */
import { bldRanges } from '../map/buildings';
import { DEM_MAX_ZOOM, DEM_VERSION, demTileUrl } from '../map/demTiles';

export const OFFLINE_CACHE = 'athena-offline';
const AREAS_KEY = 'athena_offline_areas';
export const MAX_TILES = 40_000;
const CONCURRENCY = 6;

export type Layer = 'vector' | 'sat' | 'dem' | 'bld';
export type BBox = [number, number, number, number]; // 서, 남, 동, 북
/** 위성 타일이 있는 범위·확대 단계 (map/style.ts 의 sat 소스와 같게) */
const SAT_BOUNDS: BBox = [124, 33, 132, 39];
const SAT_ZOOM: [number, number] = [6, 14];
const VECTOR_ZOOM: [number, number] = [0, 14];
/** 3D 지형 고도 타일 (map/style.ts dem 소스와 같게) */
const DEM_BOUNDS: BBox = [119.5, 31.0, 133.5, 41.8];
const DEM_ZOOM: [number, number] = [0, DEM_MAX_ZOOM];
/** 예상 용량(바이트/장): 게이트웨이 타일 캐시의 실제 평균 (벡터는 압축을 푼 pbf). 받고 나면 실제 값으로 보여 준다 */
const EST_BYTES: Record<Layer, number> = { vector: 36_000, sat: 14_000, dem: 30_000, bld: 40_000 }; // bld 는 추정 (실제 자료로 고칠 것)

export interface OfflineArea {
  id: string;
  name: string;
  bbox: BBox;
  maxZoom: number;
  layers: Layer[];
  tiles: number;
  bytes: number;
  failed: number;
  at: string;
  /** 받을 때의 고도 자료 판 (map/demTiles.ts DEM_VERSION). 없으면 30m 이전 */
  demV?: number;
}

// ── 타일 계산 ──
const lon2x = (lon: number, z: number) => Math.floor(((lon + 180) / 360) * 2 ** z);
const lat2y = (lat: number, z: number) => {
  const r = (Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
};
const clampXY = (v: number, z: number) => Math.max(0, Math.min(2 ** z - 1, v));

function intersect(a: BBox, b: BBox): BBox | null {
  const r: BBox = [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
  return r[0] < r[2] && r[1] < r[3] ? r : null;
}

/** 층·확대 단계별 타일 범위 { z, x0, x1, y0, y1 } */
function ranges(bbox: BBox, layer: Layer, maxZoom: number) {
  if (layer === 'bld') return bldRanges(bbox, maxZoom);
  const box = layer === 'sat' ? intersect(bbox, SAT_BOUNDS) : layer === 'dem' ? intersect(bbox, DEM_BOUNDS) : bbox;
  if (!box) return [];
  const [zmin, zmax] = layer === 'sat' ? SAT_ZOOM : layer === 'dem' ? DEM_ZOOM : VECTOR_ZOOM;
  const out: { z: number; x0: number; x1: number; y0: number; y1: number }[] = [];
  // 고도는 받는 확대 단계와 상관없이 늘 끝 단계까지: 등고선은 이웃 고도 타일이 하나라도 없으면 그 칸 전체를 못 그린다
  const top = layer === 'dem' ? zmax : Math.min(maxZoom, zmax);
  for (let z = zmin; z <= top; z++) {
    out.push({
      z, x0: clampXY(lon2x(box[0], z), z), x1: clampXY(lon2x(box[2], z), z),
      y0: clampXY(lat2y(box[3], z), z), y1: clampXY(lat2y(box[1], z), z),
    });
  }
  return out;
}

export function estimate(bbox: BBox, maxZoom: number, layers: Layer[]): { tiles: number; bytes: number } {
  let tiles = 0, bytes = 0;
  for (const layer of layers) {
    for (const r of ranges(bbox, layer, maxZoom)) {
      const n = (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1);
      tiles += n;
      bytes += n * EST_BYTES[layer];
    }
  }
  return { tiles, bytes };
}

function* tileUrls(area: Pick<OfflineArea, 'bbox' | 'maxZoom' | 'layers'>) {
  for (const layer of area.layers) {
    for (const r of ranges(area.bbox, layer, area.maxZoom)) {
      for (let x = r.x0; x <= r.x1; x++) {
        for (let y = r.y0; y <= r.y1; y++) yield { layer, z: r.z, x, y, url: layer === 'dem' ? demTileUrl(location.origin, r.z, x, y) : `${location.origin}/tiles/${layer}/${r.z}/${x}/${y}` };
      }
    }
  }
}

function covers(area: OfflineArea, layer: Layer, z: number, x: number, y: number): boolean {
  if (!area.layers.includes(layer)) return false;
  const r = ranges(area.bbox, layer, area.maxZoom).find(q => q.z === z);
  return !!r && x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1;
}

/** 작전구역(원) → 사각 범위 */
export function aoBBox(ao: { lat: number; lon: number; radius_nm: number }): BBox {
  const dLat = ao.radius_nm / 60;
  const dLon = ao.radius_nm / (60 * Math.max(0.1, Math.cos((ao.lat * Math.PI) / 180)));
  return [ao.lon - dLon, ao.lat - dLat, ao.lon + dLon, ao.lat + dLat];
}

// ── 지역 목록 ──
export function loadAreas(): OfflineArea[] {
  try {
    const v = JSON.parse(localStorage.getItem(AREAS_KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function saveAreas(list: OfflineArea[]) {
  try { localStorage.setItem(AREAS_KEY, JSON.stringify(list)); } catch { /* 저장 공간 부족 등 */ }
  emit();
}

export const offlineSupported = () => typeof caches !== 'undefined' && window.isSecureContext;

export async function storageInfo(): Promise<{ used: number; quota: number; persisted: boolean } | null> {
  if (!navigator.storage?.estimate) return null;
  const [e, persisted] = await Promise.all([navigator.storage.estimate(), navigator.storage.persisted?.() ?? Promise.resolve(false)]);
  return { used: e.usage ?? 0, quota: e.quota ?? 0, persisted };
}

// ── 받기 (모듈 하나에 작업 하나) ──
export interface Job { area: OfflineArea; total: number; done: number; skipped: number; failed: number; bytes: number; cancelled: boolean; error?: string }
let job: Job | null = null;
const listeners = new Set<() => void>();
function emit() { listeners.forEach(f => f()); }
export function subscribe(f: () => void) { listeners.add(f); return () => { listeners.delete(f); }; }
export const currentJob = () => job;
export function cancelJob() { if (job) { job.cancelled = true; emit(); } }

/** 앱이 지금 쓰는 파일을 서비스 워커에 저장하게 한다 (오프라인에서 앱 화면이 열리게) */
export function cacheAppShell() {
  const sw = navigator.serviceWorker?.controller;
  if (!sw) return;
  const urls = ['/', ...performance.getEntriesByType('resource').map(e => e.name), ...Array.from(document.scripts, s => s.src),
    ...Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"],link[rel="modulepreload"]'), l => l.href)]
    .filter(u => u && u.startsWith(location.origin) && !u.includes('/api/') && !u.includes('/tiles/'));
  sw.postMessage({ type: 'cache-app', urls });
}

export async function download(token: string, spec: { name: string; bbox: BBox; maxZoom: number; layers: Layer[] }): Promise<void> {
  if (job) throw new Error('이미 받는 중입니다');
  const est = estimate(spec.bbox, spec.maxZoom, spec.layers);
  if (est.tiles > MAX_TILES) throw new Error(`타일이 너무 많습니다 (${est.tiles.toLocaleString()}장). 범위를 줄이거나 확대 단계를 낮추세요`);
  cacheAppShell();
  // 저장 공간이 모자라면 브라우저가 지울 수 있으므로 영구 보관을 요청한다 (거절돼도 받기는 한다)
  try { await navigator.storage?.persist?.(); } catch { /* 무시 */ }
  const area: OfflineArea = {
    id: `a${Date.now().toString(36)}`, name: spec.name.trim() || '오프라인 지역', bbox: spec.bbox, maxZoom: spec.maxZoom,
    layers: spec.layers, tiles: 0, bytes: 0, failed: 0, at: new Date().toISOString(), demV: DEM_VERSION,
  };
  const j: Job = { area, total: est.tiles, done: 0, skipped: 0, failed: 0, bytes: 0, cancelled: false };
  job = j;
  emit();
  const cache = await caches.open(OFFLINE_CACHE);
  const it = tileUrls(area);
  let lastEmit = 0;
  const worker = async () => {
    for (let next = it.next(); !next.done && !j.cancelled; next = it.next()) {
      const { url } = next.value;
      try {
        if (await cache.match(url)) {
          j.skipped++;
        } else {
          const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
          if ((res.headers.get('Cache-Control') || '').includes('no-store')) {
            j.failed++; // 게이트웨이에 자료가 없음 — 빈 타일로 저장하면 나중에 자료를 넣어도 이 지역은 계속 비어 보인다
          } else if (res.status === 200 || res.status === 204) {
            const blob = res.status === 200 ? await res.blob() : null;
            await cache.put(url, new Response(blob, { status: res.status, headers: { 'Content-Type': res.headers.get('Content-Type') || '' } }));
            j.bytes += blob?.size ?? 0;
          } else {
            j.failed++;
            if (res.status === 401) { j.error = '로그인이 만료되었습니다'; j.cancelled = true; }
          }
        }
      } catch (e) {
        j.failed++;
        if (e instanceof DOMException && e.name === 'QuotaExceededError') { j.error = '단말 저장 공간이 부족합니다'; j.cancelled = true; }
      }
      j.done++;
      if (Date.now() - lastEmit > 250) { lastEmit = Date.now(); emit(); }
    }
  };
  try {
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  } finally {
    job = null;
    // 일부라도 받았으면 지역으로 남긴다 (다시 받으면 이미 있는 타일은 건너뛴다)
    if (j.done - j.failed > 0) {
      saveAreas([{ ...area, tiles: j.done - j.failed, bytes: j.bytes, failed: j.failed + (j.total - j.done) }, ...loadAreas()]);
    }
    lastJob = j;
    emit();
  }
}

/** 방금 끝난 작업 (결과 안내용) */
let lastJob: Job | null = null;
export const finishedJob = () => lastJob;

/** 지역 삭제: 남은 다른 지역이 쓰지 않는 타일만 지운다 */
export async function removeArea(id: string): Promise<void> {
  const list = loadAreas();
  const area = list.find(a => a.id === id);
  if (!area) return;
  const rest = list.filter(a => a.id !== id);
  const cache = await caches.open(OFFLINE_CACHE);
  for (const t of tileUrls(area)) {
    if (!rest.some(a => covers(a, t.layer, t.z, t.x, t.y))) await cache.delete(t.url);
  }
  saveAreas(rest);
}

export const fmtBytes = (n: number) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)}GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1e3))}KB`;
