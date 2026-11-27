/**
 * MGRS 격자선 (종이 지형도의 1km 방안).
 *
 * MGRS 격자선은 UTM 좌표의 1km·10km 배수 선이다. 화면 범위를 UTM 구역(경도 6°)별로 나눠
 * 각 구역에서 동거·북거 배수 선을 위경도로 바꾸고, 구역 경계와 화면에서 잘라 GeoJSON 으로 돌려준다.
 * 한반도는 51·52구역(동경 126°)에 걸치므로 경계에서 선이 끊긴다 — 종이 지도의 구역 경계와 같다.
 *
 * 이 파일은 외부 모듈을 import 하지 않는다: node --test 로 바로 시험하기 위해서다 (app/tests/mgrsGrid.test.ts).
 * 북반구만 다룬다 (운용 지역 기준).
 */

type BBox = [number, number, number, number]; // 서, 남, 동, 북

const A = 6378137;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);
const EP2 = E2 / (1 - E2);
const K0 = 0.9996;
const FALSE_E = 500000;
const D2R = Math.PI / 180;

/** 격자선 하나를 나누는 점 수 (UTM 선은 위경도에서 살짝 휘므로 곡선으로 그린다) */
const SEGMENTS = 24;
/** 이보다 선이 많아지면 그리지 않는다 (화면이 지나치게 넓을 때 멈추지 않게) */
const MAX_LINES = 1500;

export function utmZone(lon: number): number {
  return Math.floor((lon + 180) / 6) + 1;
}

const centralMeridian = (zone: number) => (zone - 1) * 6 - 180 + 3;

export function latLonToUtm(lon: number, lat: number, zone = utmZone(lon)): { zone: number; easting: number; northing: number } {
  const phi = lat * D2R;
  const sin = Math.sin(phi), cos = Math.cos(phi), tan = Math.tan(phi);
  const n = A / Math.sqrt(1 - E2 * sin * sin);
  const t = tan * tan;
  const c = EP2 * cos * cos;
  const a = cos * (lon - centralMeridian(zone)) * D2R;
  const e4 = E2 * E2, e6 = e4 * E2;
  const m = A * ((1 - E2 / 4 - 3 * e4 / 64 - 5 * e6 / 256) * phi
    - (3 * E2 / 8 + 3 * e4 / 32 + 45 * e6 / 1024) * Math.sin(2 * phi)
    + (15 * e4 / 256 + 45 * e6 / 1024) * Math.sin(4 * phi)
    - (35 * e6 / 3072) * Math.sin(6 * phi));
  const easting = K0 * n * (a + (1 - t + c) * a ** 3 / 6 + (5 - 18 * t + t * t + 72 * c - 58 * EP2) * a ** 5 / 120) + FALSE_E;
  const northing = K0 * (m + n * tan * (a * a / 2 + (5 - t + 9 * c + 4 * c * c) * a ** 4 / 24
    + (61 - 58 * t + t * t + 600 * c - 330 * EP2) * a ** 6 / 720));
  return { zone, easting, northing };
}

/** UTM → [경도, 위도] (북반구) */
export function utmToLatLon(zone: number, easting: number, northing: number): [number, number] {
  const e4 = E2 * E2, e6 = e4 * E2;
  const mu = northing / K0 / (A * (1 - E2 / 4 - 3 * e4 / 64 - 5 * e6 / 256));
  const e1 = (1 - Math.sqrt(1 - E2)) / (1 + Math.sqrt(1 - E2));
  const p1 = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu)
    + (21 * e1 * e1 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
    + (151 * e1 ** 3 / 96) * Math.sin(6 * mu)
    + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);
  const sin = Math.sin(p1), cos = Math.cos(p1), tan = Math.tan(p1);
  const c1 = EP2 * cos * cos;
  const t1 = tan * tan;
  const n1 = A / Math.sqrt(1 - E2 * sin * sin);
  const r1 = A * (1 - E2) / (1 - E2 * sin * sin) ** 1.5;
  const d = (easting - FALSE_E) / (n1 * K0);
  const lat = p1 - (n1 * tan / r1) * (d * d / 2 - (5 + 3 * t1 + 10 * c1 - 4 * c1 * c1 - 9 * EP2) * d ** 4 / 24
    + (61 + 90 * t1 + 298 * c1 + 45 * t1 * t1 - 252 * EP2 - 3 * c1 * c1) * d ** 6 / 720);
  const lon = (d - (1 + 2 * t1 + c1) * d ** 3 / 6 + (5 - 2 * c1 + 28 * t1 - 3 * c1 * c1 + 8 * EP2 + 24 * t1 * t1) * d ** 5 / 120) / cos;
  return [centralMeridian(zone) + lon / D2R, lat / D2R];
}

/** 선분을 사각형으로 자른다 (Liang–Barsky). 안에 남는 부분이 없으면 null */
function clipSegment(p: number[], q: number[], box: BBox): [number[], number[]] | null {
  const dx = q[0] - p[0], dy = q[1] - p[1];
  let t0 = 0, t1 = 1;
  const edges: [number, number][] = [[-dx, p[0] - box[0]], [dx, box[2] - p[0]], [-dy, p[1] - box[1]], [dy, box[3] - p[1]]];
  for (const [pe, qe] of edges) {
    if (pe === 0) {
      if (qe < 0) return null;
      continue;
    }
    const r = qe / pe;
    if (pe < 0) { if (r > t1) return null; if (r > t0) t0 = r; }
    else { if (r < t0) return null; if (r < t1) t1 = r; }
  }
  return [[p[0] + t0 * dx, p[1] + t0 * dy], [p[0] + t1 * dx, p[1] + t1 * dy]];
}

/** 꺾은선을 사각형으로 잘라 이어진 조각들로 */
function clipLine(coords: number[][], box: BBox): number[][][] {
  const out: number[][][] = [];
  let cur: number[][] | null = null;
  for (let i = 1; i < coords.length; i++) {
    const seg = clipSegment(coords[i - 1], coords[i], box);
    if (!seg) { cur = null; continue; }
    const last = cur?.[cur.length - 1];
    if (cur && last && last[0] === seg[0][0] && last[1] === seg[0][1]) cur.push(seg[1]);
    else { cur = [seg[0], seg[1]]; out.push(cur); }
    if (seg[1][0] !== coords[i][0] || seg[1][1] !== coords[i][1]) cur = null; // 밖으로 나감
  }
  return out;
}

const pad2 = (v: number) => String(v).padStart(2, '0');

/**
 * 화면 범위의 MGRS 격자. 단계 12 이상 1km, 9~11 10km, 그 아래는 빈 결과.
 * 선: { kind: 'line', major } (10km 배수면 major), 라벨: { kind: 'label', text } — 격자값 km 의 끝 두 자리.
 * 동거 선 라벨은 화면 아래쪽 끝, 북거 선 라벨은 왼쪽 끝에 둔다.
 */
export function mgrsGrid(bbox: BBox, zoom: number): GeoJSON.FeatureCollection {
  const empty: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };
  const step = zoom >= 12 ? 1000 : zoom >= 9 ? 10000 : 0;
  if (!step || bbox[3] <= 0) return empty;
  const [west, south, east, north] = bbox;
  const jobs: { zone: number; box: BBox; e0: number; e1: number; n0: number; n1: number }[] = [];
  let count = 0;
  for (let zone = utmZone(west); zone <= utmZone(east - 1e-9); zone++) {
    const zw = centralMeridian(zone) - 3;
    const box: BBox = [Math.max(west, zw), Math.max(south, 0), Math.min(east, zw + 6), north];
    if (box[0] >= box[2] || box[1] >= box[3]) continue;
    // 구역 안 화면 범위의 UTM 범위: 가장자리 점들의 최소·최대 (선이 휘므로 가운데 점도 본다)
    const es: number[] = [], ns: number[] = [];
    for (const lon of [box[0], (box[0] + box[2]) / 2, box[2]]) {
      for (const lat of [box[1], (box[1] + box[3]) / 2, box[3]]) {
        const u = latLonToUtm(lon, lat, zone);
        es.push(u.easting); ns.push(u.northing);
      }
    }
    const e0 = Math.floor(Math.min(...es) / step) * step, e1 = Math.ceil(Math.max(...es) / step) * step;
    const n0 = Math.floor(Math.min(...ns) / step) * step, n1 = Math.ceil(Math.max(...ns) / step) * step;
    count += (e1 - e0) / step + (n1 - n0) / step + 2;
    jobs.push({ zone, box, e0, e1, n0, n1 });
  }
  if (count > MAX_LINES) return empty;

  const features: GeoJSON.Feature[] = [];
  const add = (coords: number[][], box: BBox, value: number) => {
    const text = pad2(Math.floor(value / 1000) % 100);
    for (const piece of clipLine(coords, box)) {
      features.push({ type: 'Feature', properties: { kind: 'line', major: value % 10000 === 0 }, geometry: { type: 'LineString', coordinates: piece } });
      features.push({ type: 'Feature', properties: { kind: 'label', text }, geometry: { type: 'Point', coordinates: piece[0] } });
    }
  };
  for (const { zone, box, e0, e1, n0, n1 } of jobs) {
    for (let e = e0; e <= e1; e += step) {
      const coords: number[][] = [];
      for (let i = 0; i <= SEGMENTS; i++) coords.push(utmToLatLon(zone, e, n0 + (n1 - n0) * i / SEGMENTS));
      add(coords, box, e); // 남→북 순서라 첫 점이 화면 아래쪽 끝
    }
    for (let n = n0; n <= n1; n += step) {
      const coords: number[][] = [];
      for (let i = 0; i <= SEGMENTS; i++) coords.push(utmToLatLon(zone, e0 + (e1 - e0) * i / SEGMENTS, n));
      add(coords, box, n); // 서→동 순서라 첫 점이 화면 왼쪽 끝
    }
  }
  return { type: 'FeatureCollection', features };
}
