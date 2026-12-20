/**
 * DEM 기반 지형 가시선(LOS) · 차폐(사각지대) 분석.
 *
 * - 순수 계산(샘플링·시선 판정)과 DEM 타일 로더(게이트웨이 /tiles/dem, Terrarium PNG)를 함께 둔다.
 * - 외부 모듈을 import 하지 않는다 (node --test 로 시험: app/tests/fireSupport.test.ts).
 *   고도 타일 주소·판·최대 단계는 demTiles.ts(DEM_VERSION=3, DEM_MAX_ZOOM=12)와 같게 유지한다.
 * - 네트워크 끊김·타일 없음·PNG 복호화 실패는 모두 null 로 돌려주고, 분석은 평탄 지형 폴백으로 표시한다.
 */

export interface LatLon { lat: number; lon: number }

export const LOS_SEGMENTS = 48;
export const DEM_TILE_VERSION = 3;
export const DEM_MAX_ZOOM = 12;
const TILE_PX = 256;
const EARTH_R_M = 6371008.8;
const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

// ── Terrarium 고도 디코딩 · 타일 주소 ────────────────────────────────────────

/** Terrarium: 고도(m) = R*256 + G + B/256 − 32768 (gateway/gateway/dem.py 와 같게) */
export function terrariumElevation(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

export function demTileUrl(origin: string, z: number, x: number, y: number): string {
  return `${origin}/tiles/dem/${z}/${x}/${y}?v=${DEM_TILE_VERSION}`;
}

/** 경위도 → 단계 z 타일의 분수 좌표 (Web Mercator) */
export function tileFraction(lon: number, lat: number, z: number): { x: number; y: number } {
  const n = 2 ** z;
  const x = ((lon + 180) / 360) * n;
  const phi = Math.max(-85.05112878, Math.min(85.05112878, lat)) * D2R;
  const y = ((1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2) * n;
  return { x, y };
}

// ── 선 샘플링 · 가시선 판정 ──────────────────────────────────────────────────

export function distanceM(a: LatLon, b: LatLon): number {
  const dp = (b.lat - a.lat) * D2R;
  const dl = (b.lon - a.lon) * D2R;
  const s = Math.sin(dp / 2) ** 2 + Math.cos(a.lat * D2R) * Math.cos(b.lat * D2R) * Math.sin(dl / 2) ** 2;
  return 2 * EARTH_R_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

export interface LineSample { t: number; lat: number; lon: number; distM: number }

/** from → to 대권을 segments 등분한 점 (양 끝 포함, segments+1 개) */
export function sampleLine(from: LatLon, to: LatLon, segments = LOS_SEGMENTS): LineSample[] {
  const total = distanceM(from, to);
  const d = total / EARTH_R_M;
  const p1 = from.lat * D2R, l1 = from.lon * D2R, p2 = to.lat * D2R, l2 = to.lon * D2R;
  const out: LineSample[] = [];
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    let lat = from.lat, lon = from.lon;
    if (i === 0 || i === segments) {
      lat = i === 0 ? from.lat : to.lat;
      lon = i === 0 ? from.lon : to.lon;
    } else if (d > 1e-10 && Math.sin(d) > 1e-12) {
      const a = Math.sin((1 - t) * d) / Math.sin(d);
      const b = Math.sin(t * d) / Math.sin(d);
      const x = a * Math.cos(p1) * Math.cos(l1) + b * Math.cos(p2) * Math.cos(l2);
      const y = a * Math.cos(p1) * Math.sin(l1) + b * Math.cos(p2) * Math.sin(l2);
      const z = a * Math.sin(p1) + b * Math.sin(p2);
      lat = Math.atan2(z, Math.hypot(x, y)) * R2D;
      lon = Math.atan2(y, x) * R2D;
    } else {
      lat = from.lat + (to.lat - from.lat) * t;
      lon = from.lon + (to.lon - from.lon) * t;
    }
    out.push({ t, lat, lon, distM: total * t });
  }
  return out;
}

export interface LosSample { t: number; lat: number; lon: number; distM: number; elevM: number; visible: boolean }
export interface LosSegment { from: LatLon; to: LatLon; visible: boolean }
export interface LosRidge {
  index: number;
  lat: number;
  lon: number;
  distM: number;
  elevM: number;
  /** 능선이 표적(표적 높이 포함) 시선 위로 솟은 높이(m). 양수면 표적을 가린다 */
  blockedM: number;
}

export interface LosProfile {
  /** 고도 자료가 없어 평탄 지형(0m)으로 계산했다 */
  fallback: boolean;
  totalM: number;
  samples: LosSample[];
  segments: LosSegment[];
  /** 표적(표적 높이 포함)이 관측자에게 보이는가 */
  visible: boolean;
  /** 가장 큰 시선 차폐를 만드는 능선 점 */
  ridge: LosRidge | null;
  minElevM: number;
  maxElevM: number;
  observerElevM: number;
  targetElevM: number;
}

export interface AnalyzeLosOptions {
  from: LatLon;
  to: LatLon;
  /** 샘플 개수(segments+1). null 이면 그 자리는 고도 자료 없음으로 보고 폴백한다 */
  elevations: (number | null)[];
  observerHeightM?: number;
  targetHeightM?: number;
  segments?: number;
  /** 대기 굴절 계수(기본 4/3). null 이면 지구 곡률을 무시한다 */
  refractionK?: number | null;
}

/**
 * 지형 고도 배열로 관측자 → 표적 가시선을 판정한다.
 * 각 지형 샘플은 관측자 눈(지표 + observerHeight)보다 높은 "보이는 각"을 가질 때만 보이고(가시),
 * 앞선 능선에 가려 각이 낮아지면 차폐(사각지대)다. 표적은 targetHeight 를 더한 꼭대기로 판정한다.
 */
export function analyzeLineOfSight(opts: AnalyzeLosOptions): LosProfile {
  const segments = Math.max(1, opts.segments ?? Math.max(1, opts.elevations.length - 1));
  const line = sampleLine(opts.from, opts.to, segments);
  const raw = line.map((_, i) => opts.elevations[i]);
  const fallback = raw.some(e => e == null || !Number.isFinite(e as number));
  const elevs = raw.map(e => (e == null || !Number.isFinite(e as number) ? 0 : (e as number)));
  const totalM = line[line.length - 1].distM;
  const obsH = opts.observerHeightM ?? 1.7;
  const tgtH = opts.targetHeightM ?? 2.0;
  const k = opts.refractionK === undefined ? 4 / 3 : opts.refractionK;
  const rEff = k && k > 0 ? EARTH_R_M * k : Infinity;
  const drop = (s: number) => (Number.isFinite(rEff) ? (s * s) / (2 * rEff) : 0);
  const z0 = elevs[0] + obsH;

  const visibleFlags: boolean[] = new Array(line.length).fill(true);
  let horizon = -Infinity;
  let ridgeIdx = -1;
  for (let i = 1; i <= segments; i++) {
    const s = line[i].distM;
    const z = elevs[i] - drop(s);
    const ang = s > 1e-9 ? (z - z0) / s : Infinity;
    if (i < segments) {
      visibleFlags[i] = fallback ? true : ang >= horizon - 1e-12;
      if (ang > horizon) { horizon = ang; ridgeIdx = i; }
    } else {
      const zTgt = elevs[i] + tgtH - drop(s);
      const angT = s > 1e-9 ? (zTgt - z0) / s : Infinity;
      visibleFlags[i] = fallback ? true : angT >= horizon - 1e-12;
    }
  }

  const samples: LosSample[] = line.map((p, i) => ({
    t: p.t, lat: p.lat, lon: p.lon, distM: p.distM, elevM: elevs[i], visible: visibleFlags[i],
  }));
  const segs: LosSegment[] = [];
  for (let i = 1; i <= segments; i++) {
    segs.push({
      from: { lat: line[i - 1].lat, lon: line[i - 1].lon },
      to: { lat: line[i].lat, lon: line[i].lon },
      visible: visibleFlags[i],
    });
  }

  const anyOccluded = !visibleFlags[segments] || visibleFlags.slice(1, segments).some(v => !v);
  let ridge: LosRidge | null = null;
  if (!fallback && ridgeIdx > 0 && anyOccluded) {
    const s = line[ridgeIdx].distM;
    const targetTop = elevs[segments] + tgtH - drop(totalM);
    const losAtRidge = z0 + (targetTop - z0) * (totalM > 0 ? s / totalM : 0);
    const ridgeZ = elevs[ridgeIdx] - drop(s);
    ridge = {
      index: ridgeIdx, lat: line[ridgeIdx].lat, lon: line[ridgeIdx].lon, distM: s,
      elevM: elevs[ridgeIdx], blockedM: ridgeZ - losAtRidge,
    };
  }

  return {
    fallback, totalM, samples, segments: segs,
    visible: visibleFlags[segments],
    ridge,
    minElevM: Math.min(...elevs),
    maxElevM: Math.max(...elevs),
    observerElevM: elevs[0],
    targetElevM: elevs[segments],
  };
}

// ── DEM 타일 로더 (브라우저 fetch · PNG 복호화) ───────────────────────────────

export interface DemTile { width: number; height: number; data: Uint8ClampedArray }
export type DemTileDecoder = (blob: Blob) => Promise<DemTile | null>;

export interface DemSamplerOptions {
  origin: string;
  token: string | (() => string);
  zoom?: number;
  timeoutMs?: number;
  cacheSize?: number;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  decode?: DemTileDecoder;
}

export interface DemSampler {
  zoom: number;
  elevationAt(lat: number, lon: number): Promise<number | null>;
  clear(): void;
  stats(): { requests: number; hits: number; failures: number; cached: number };
}

async function decodePngDefault(blob: Blob): Promise<DemTile | null> {
  try {
    const doc = typeof document !== 'undefined' ? document : null;
    if (doc) {
      let source: CanvasImageSource | null = null;
      let w = 0, h = 0;
      if (typeof createImageBitmap === 'function') {
        const bmp = await createImageBitmap(blob);
        source = bmp;
        w = bmp.width;
        h = bmp.height;
      } else {
        const url = URL.createObjectURL(blob);
        try {
          const img = await new Promise<HTMLImageElement>((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('PNG 복호화 실패'));
            el.src = url;
          });
          source = img;
          w = img.naturalWidth;
          h = img.naturalHeight;
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      if (!source || !w || !h) return null;
      const canvas = doc.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(source, 0, 0);
      if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) source.close();
      const img = ctx.getImageData(0, 0, w, h);
      return { width: img.width, height: img.height, data: img.data };
    }
    if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas === 'function') {
      const bmp = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const img = ctx.getImageData(0, 0, bmp.width, bmp.height);
      return { width: img.width, height: img.height, data: img.data };
    }
    return null;
  } catch {
    return null;
  }
}

const clampIdx = (v: number, max: number) => Math.max(0, Math.min(max, v));

function bilinearElevation(tile: DemTile, px: number, py: number): number | null {
  const w = tile.width, h = tile.height;
  if (!w || !h || tile.data.length < w * h * 4) return null;
  const x = Math.max(0, Math.min(w - 1, px - 0.5));
  const y = Math.max(0, Math.min(h - 1, py - 0.5));
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const x1 = clampIdx(x0 + 1, w - 1), y1 = clampIdx(y0 + 1, h - 1);
  const fx = x - x0, fy = y - y0;
  const at = (ix: number, iy: number) => {
    const i = (iy * w + ix) * 4;
    return terrariumElevation(tile.data[i], tile.data[i + 1], tile.data[i + 2]);
  };
  const e00 = at(x0, y0), e10 = at(x1, y0), e01 = at(x0, y1), e11 = at(x1, y1);
  const top = e00 * (1 - fx) + e10 * fx;
  const bot = e01 * (1 - fx) + e11 * fx;
  return top * (1 - fy) + bot * fy;
}

export function createDemSampler(opts: DemSamplerOptions): DemSampler {
  const zoom = Math.max(0, Math.min(DEM_MAX_ZOOM, Math.floor(opts.zoom ?? DEM_MAX_ZOOM)));
  const n = 2 ** zoom;
  const timeoutMs = opts.timeoutMs ?? 6000;
  const cacheSize = Math.max(4, opts.cacheSize ?? 48);
  const fetchImpl = opts.fetchImpl ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const decode = opts.decode ?? decodePngDefault;
  const cache = new Map<string, Promise<DemTile | null>>();
  const stats = { requests: 0, hits: 0, failures: 0 };

  const tokenOf = () => (typeof opts.token === 'function' ? opts.token() : opts.token);

  const loadTile = (tx: number, ty: number): Promise<DemTile | null> => {
    const key = `${zoom}/${tx}/${ty}`;
    const hit = cache.get(key);
    if (hit) {
      stats.hits++;
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const p = (async (): Promise<DemTile | null> => {
      stats.requests++;
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
      try {
        const res = await fetchImpl(demTileUrl(opts.origin, zoom, tx, ty), {
          headers: { Authorization: `Bearer ${tokenOf()}` },
          signal: ctl?.signal,
        });
        if (!res.ok) { stats.failures++; return null; }
        const blob = await res.blob();
        const tile = await decode(blob);
        if (!tile) { stats.failures++; return null; }
        return tile;
      } catch {
        stats.failures++;
        return null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    cache.set(key, p);
    while (cache.size > cacheSize) {
      const first = cache.keys().next().value;
      if (first === undefined) break;
      cache.delete(first);
    }
    return p;
  };

  const elevationAt = async (lat: number, lon: number): Promise<number | null> => {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    const f = tileFraction(lon, lat, zoom);
    const tx = Math.floor(f.x), ty = Math.floor(f.y);
    if (tx < 0 || tx >= n || ty < 0 || ty >= n) return null;
    const tile = await loadTile(tx, ty);
    if (!tile) return null;
    const px = (f.x - tx) * tile.width;
    const py = (f.y - ty) * tile.height;
    return bilinearElevation(tile, px, py);
  };

  return {
    zoom,
    elevationAt,
    clear: () => cache.clear(),
    stats: () => ({ ...stats, cached: cache.size }),
  };
}

/** from → to 선의 샘플 고도를 한꺼번에 읽는다 (실패 지점은 null → 폴백) */
export async function sampleElevations(from: LatLon, to: LatLon, sampler: DemSampler, segments = LOS_SEGMENTS): Promise<(number | null)[]> {
  const pts = sampleLine(from, to, segments);
  const seen = new Map<string, Promise<number | null>>();
  return Promise.all(pts.map(p => {
    const key = `${p.lat.toFixed(5)},${p.lon.toFixed(5)}`;
    let job = seen.get(key);
    if (!job) {
      job = sampler.elevationAt(p.lat, p.lon).catch(() => null);
      seen.set(key, job);
    }
    return job;
  }));
}

/** DEM 없이 평탄 지형(0m)으로 분석할 때 */
export function fallbackProfile(from: LatLon, to: LatLon, opts: { observerHeightM?: number; targetHeightM?: number; segments?: number } = {}): LosProfile {
  const segments = opts.segments ?? LOS_SEGMENTS;
  return analyzeLineOfSight({
    from, to, elevations: new Array(segments + 1).fill(null),
    observerHeightM: opts.observerHeightM, targetHeightM: opts.targetHeightM, segments,
  });
}

/** 단면도 차트에 쓰는 좌표 정규화 (0~1). min/max 가 같으면 가운데에 둔다 */
export function profileNormalized(profile: LosProfile): { x: number; y: number; elevM: number; visible: boolean }[] {
  const lo = profile.minElevM, hi = profile.maxElevM;
  const span = hi - lo;
  const n = profile.samples.length;
  return profile.samples.map((s, i) => ({
    x: n > 1 ? i / (n - 1) : 0,
    y: span > 1e-6 ? (s.elevM - lo) / span : 0.5,
    elevM: s.elevM,
    visible: s.visible,
  }));
}

export const LOS_TILE_PX = TILE_PX;
