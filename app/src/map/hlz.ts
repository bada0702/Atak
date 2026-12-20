/**
 * HLZ(헬기 착륙지) 적합성 자동 판정 — 반경 50m 안 13개 지점의 DEM 고도로 최대 경사도·고도 편차·권장 진입 방향을 계산한다.
 *
 * - 순수 계산(샘플 위치, 경사도·평면 경사·판정, 오버레이 피처)과 DEM 샘플 호출을 함께 둔다.
 * - 고도 자료는 los.ts 의 Terrarium DEM 샘플러(createDemSampler)를 그대로 넘겨받는다(HlzElevationSource).
 * - 외부 모듈을 import 하지 않는다 (node --test 로 시험: app/tests/fieldKit.test.ts).
 */

export interface LatLon { lat: number; lon: number }

export const HLZ_RADIUS_M = 50;
export const HLZ_INNER_FRACTION = 0.5;
/** 양호 ≤ 7° */
export const HLZ_SLOPE_GOOD_MAX = 7;
/** 주의 7~15°, 착륙 불가 > 15° */
export const HLZ_SLOPE_CAUTION_MAX = 15;
/** 판정에 필요한 최소 유효 고도 샘플 수 (중심 + 내측 4점) */
export const HLZ_MIN_VALID = 5;

const EARTH_R_M = 6371008.8;
const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

export type HlzGrade = 'good' | 'caution' | 'unsuitable' | 'unknown';
export const HLZ_GRADE_KO: Record<HlzGrade, string> = {
  good: '양호', caution: '주의', unsuitable: '착륙 불가', unknown: '판정 불가',
};
export const HLZ_GRADE_COLOR: Record<HlzGrade, string> = {
  good: '#2fd36b', caution: '#f5b94a', unsuitable: '#ff4040', unknown: '#94a3b8',
};

/** center 에서 방위각 bearing(°), 거리 meters(m) 만큼 간 지점 */
export function movePoint(from: LatLon, bearing: number, meters: number): LatLon {
  const d = meters / EARTH_R_M;
  const br = bearing * D2R;
  const p1 = from.lat * D2R;
  const p2 = Math.asin(Math.sin(p1) * Math.cos(d) + Math.cos(p1) * Math.sin(d) * Math.cos(br));
  const l2 = from.lon * D2R + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(p1), Math.cos(d) - Math.sin(p1) * Math.sin(p2));
  return { lat: p2 * R2D, lon: ((l2 * R2D + 540) % 360) - 180 };
}

export interface HlzSampleSpec { lat: number; lon: number; dx: number; dy: number; distM: number; bearingDeg: number }

/**
 * 반경 radiusM 안 13개 표본점: 중심 1 + 내측(반경의 50%) 4방위 + 외측(반경 100%) 8방위.
 * dx(동)m · dy(북)m 는 중심 기준 평면 좌표.
 */
export function hlzSamplePoints(center: LatLon, radiusM = HLZ_RADIUS_M): HlzSampleSpec[] {
  const r = radiusM > 0 ? radiusM : HLZ_RADIUS_M;
  const specs: { bearingDeg: number; distM: number }[] = [{ bearingDeg: 0, distM: 0 }];
  for (let i = 0; i < 4; i++) specs.push({ bearingDeg: i * 90, distM: r * HLZ_INNER_FRACTION });
  for (let i = 0; i < 8; i++) specs.push({ bearingDeg: i * 45, distM: r });
  return specs.map(s => {
    const p = s.distM > 0 ? movePoint(center, s.bearingDeg, s.distM) : center;
    return {
      lat: p.lat, lon: p.lon,
      dx: s.distM * Math.sin(s.bearingDeg * D2R),
      dy: s.distM * Math.cos(s.bearingDeg * D2R),
      distM: s.distM, bearingDeg: s.bearingDeg,
    };
  });
}

/** 반경 radiusM 원의 닫힌 고리 [lon, lat][] (경계 표시용) */
export function hlzRing(center: LatLon, radiusM = HLZ_RADIUS_M, steps = 48): [number, number][] {
  const ring: [number, number][] = [];
  for (let i = 0; i <= steps; i++) {
    const p = movePoint(center, (i / steps) * 360, radiusM);
    ring.push([p.lon, p.lat]);
  }
  ring[ring.length - 1] = ring[0];
  return ring;
}

export interface HlzPoint extends HlzSampleSpec { elevM: number | null }

export interface HlzAssessment {
  center: LatLon;
  radiusM: number;
  sampleCount: number;
  validCount: number;
  /** 고도 자료가 일부/전부 없어 판정이 제한적이다 */
  fallback: boolean;
  samples: HlzPoint[];
  /** 최대 경사도 (°) — 표본 쌍 중 가장 기울어진 값 */
  slopeDeg: number | null;
  /** 최소자승 평면의 경사도 (°) */
  planeSlopeDeg: number | null;
  /** 최고−최저 고도 (m) */
  spreadM: number | null;
  minElevM: number | null;
  maxElevM: number | null;
  grade: HlzGrade;
  gradeKo: string;
  /** 권장 진입 방향 (오르막 쪽 진북 방위 °). 평탄하거나 판정 불가면 null */
  approachDeg: number | null;
  approachNote: string;
  message: string;
}

export interface AnalyzeHlzOptions {
  radiusM?: number;
  /** 최대 경사를 잴 두 점 사이의 최소 수평 거리 (m). 기본 반경의 40%(20m) — 짧은 밑변의 DEM 잡음 완화 */
  minBaselineM?: number;
}

export function gradeHlz(slopeDeg: number | null): HlzGrade {
  if (slopeDeg == null || !Number.isFinite(slopeDeg)) return 'unknown';
  if (slopeDeg <= HLZ_SLOPE_GOOD_MAX) return 'good';
  if (slopeDeg <= HLZ_SLOPE_CAUTION_MAX) return 'caution';
  return 'unsuitable';
}

const norm360 = (deg: number): number => ((deg % 360) + 360) % 360;
const pad3 = (n: number): string => String(Math.round(n) % 360).padStart(3, '0');

/**
 * 13개 표본점의 고도(m, null=자료 없음)로 HLZ 경사도를 판정한다.
 * slopeDeg 는 두 점 사이 최대 경사(atan(|Δz|/수평거리)), planeSlopeDeg 는 최소자승 평면의 경사다.
 */
export function analyzeHlzElevations(center: LatLon, elevations: (number | null)[], opts: AnalyzeHlzOptions = {}): HlzAssessment {
  const radiusM = opts.radiusM && opts.radiusM > 0 ? opts.radiusM : HLZ_RADIUS_M;
  const specs = hlzSamplePoints(center, radiusM);
  const samples: HlzPoint[] = specs.map((s, i) => {
    const raw = elevations[i];
    const e = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    return { ...s, elevM: e };
  });
  const valid = samples.filter((s): s is HlzPoint & { elevM: number } => s.elevM != null);
  const base: HlzAssessment = {
    center: { lat: center.lat, lon: center.lon }, radiusM,
    sampleCount: samples.length, validCount: valid.length, fallback: valid.length < samples.length, samples,
    slopeDeg: null, planeSlopeDeg: null, spreadM: null, minElevM: null, maxElevM: null,
    grade: 'unknown', gradeKo: HLZ_GRADE_KO.unknown, approachDeg: null, approachNote: '',
    message: '',
  };

  if (valid.length === 0) {
    return { ...base, message: 'DEM 고도 자료를 불러오지 못해 HLZ 경사도를 판정할 수 없습니다 — 통신 상태나 오프라인 지도(DEM) 저장을 확인하세요.' };
  }
  if (valid.length < HLZ_MIN_VALID) {
    return { ...base, message: `DEM 고도 표본이 부족합니다 (${valid.length}/${samples.length}) — 잠시 후 다시 시도하거나 통신·오프라인 지도를 확인하세요.` };
  }

  let minE = Infinity, maxE = -Infinity;
  for (const s of valid) { if (s.elevM < minE) minE = s.elevM; if (s.elevM > maxE) maxE = s.elevM; }
  const spreadM = maxE - minE;

  // 최대 경사도: 충분히 떨어진(%) 두 표본 사이 |Δz| / 수평거리
  const minBaseline = opts.minBaselineM && opts.minBaselineM > 0 ? opts.minBaselineM : radiusM * 0.4;
  let maxSlopeRad = 0;
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      const a = valid[i], b = valid[j];
      const dh = Math.hypot(a.dx - b.dx, a.dy - b.dy);
      if (dh < minBaseline || dh < 1e-6) continue;
      const slope = Math.atan(Math.abs(a.elevM - b.elevM) / dh);
      if (slope > maxSlopeRad) maxSlopeRad = slope;
    }
  }
  const slopeDeg = maxSlopeRad * R2D;

  // 최소자승 평면 z = a*x(동) + b*y(북) + c
  const n = valid.length;
  const mdx = valid.reduce((s, p) => s + p.dx, 0) / n;
  const mdy = valid.reduce((s, p) => s + p.dy, 0) / n;
  const mdz = valid.reduce((s, p) => s + p.elevM, 0) / n;
  let sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0;
  for (const p of valid) {
    const x = p.dx - mdx, y = p.dy - mdy, z = p.elevM - mdz;
    sxx += x * x; syy += y * y; sxy += x * y; sxz += x * z; syz += y * z;
  }
  const det = sxx * syy - sxy * sxy;
  const a = det > 1e-9 ? (sxz * syy - syz * sxy) / det : 0;
  const b = det > 1e-9 ? (syz * sxx - sxz * sxy) / det : 0;
  const grad = Math.hypot(a, b);
  const planeSlopeDeg = Math.atan(grad) * R2D;

  const grade = gradeHlz(slopeDeg);
  let approachDeg: number | null = null;
  let approachNote = '';
  if (grad >= Math.tan(0.5 * D2R)) {
    // a = 동쪽 오르막 기울기, b = 북쪽 오르막 기울기 → 오르막 방향 진북 방위
    approachDeg = norm360(Math.atan2(a, b) * R2D);
    approachNote = `오르막 ${pad3(approachDeg)}° 방향으로 착륙 권장 — 이탈은 내리막, 가능하면 바람을 맞으며 접근하세요.`;
  } else {
    approachNote = '평탄 — 진입 방향 제약이 없습니다(가능하면 바람을 맞으며 접근).';
  }

  const warnings: string[] = [];
  if (valid.length < samples.length) warnings.push(`일부 DEM 고도 누락(${valid.length}/${samples.length}) — 참고용 판정`);
  if (grade === 'unsuitable') warnings.push('최대 경사 15° 초과 — 헬기 착륙 부적합');
  else if (grade === 'caution') warnings.push('경사 7° 초과 — 접근·착륙 주의');

  return {
    ...base, fallback: valid.length < samples.length,
    slopeDeg, planeSlopeDeg, spreadM, minElevM: minE, maxElevM: maxE,
    grade, gradeKo: HLZ_GRADE_KO[grade], approachDeg, approachNote, message: warnings.join(' · '),
  };
}

export interface HlzElevationSource {
  elevationAt(lat: number, lon: number): Promise<number | null>;
}

/** los.ts 의 DEM 샘플러로 13개 표본 고도를 읽어 판정한다 (읽기 실패한 점은 null) */
export async function sampleHlz(center: LatLon, sampler: HlzElevationSource, opts: AnalyzeHlzOptions = {}): Promise<HlzAssessment> {
  const radiusM = opts.radiusM && opts.radiusM > 0 ? opts.radiusM : HLZ_RADIUS_M;
  const pts = hlzSamplePoints(center, radiusM);
  const elevations = await Promise.all(pts.map(p => sampler.elevationAt(p.lat, p.lon).catch(() => null)));
  return analyzeHlzElevations(center, elevations, opts);
}

export interface HlzOverlayFeature {
  type: 'Feature';
  geometry:
    | { type: 'Point'; coordinates: [number, number] }
    | { type: 'LineString'; coordinates: [number, number][] }
    | { type: 'Polygon'; coordinates: [number, number][][] };
  properties: { field: 'area' | 'line' | 'pt' | 'label'; color?: string; label?: string; dash?: boolean; width?: number };
}

/** 지도 오버레이: 반경 원(면), 중심점, 판정 라벨, 권장 진입 방향 화살선 */
export function hlzOverlayFeatures(a: HlzAssessment): HlzOverlayFeature[] {
  const color = HLZ_GRADE_COLOR[a.grade];
  const c = a.center;
  const label = `HLZ ${a.gradeKo}${a.slopeDeg != null ? ` ${a.slopeDeg.toFixed(1)}°` : ''}`;
  const feats: HlzOverlayFeature[] = [
    { type: 'Feature', geometry: { type: 'Polygon', coordinates: [hlzRing(c, a.radiusM)] }, properties: { field: 'area', color, dash: true } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [c.lon, c.lat] }, properties: { field: 'pt', color } },
    { type: 'Feature', geometry: { type: 'Point', coordinates: [c.lon, c.lat] }, properties: { field: 'label', color, label } },
  ];
  if (a.approachDeg != null) {
    const tail = movePoint(c, a.approachDeg + 180, a.radiusM * 1.6);
    const head = movePoint(c, a.approachDeg, a.radiusM * 0.35);
    feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[tail.lon, tail.lat], [head.lon, head.lat]] }, properties: { field: 'line', color, width: 2.4 } });
    feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: [tail.lon, tail.lat] }, properties: { field: 'label', color, label: `진입 ${pad3(a.approachDeg)}°` } });
  }
  return feats;
}

export const fmtHlzSlope = (deg: number | null): string => (deg == null ? '—' : `${deg.toFixed(1)}°`);
export const fmtHlzSpread = (m: number | null): string => (m == null ? '—' : `${m.toFixed(1)}m`);
