/**
 * 3D 건물: 국가 건물 자료 타일(게이트웨이 /tiles/bld)과 OSM 건물 중 무엇을 세울지 정한다.
 *
 * 국가 자료가 있으면 3D 에서 OSM 건물을 끈다. 같은 건물이 두 번 세워져 깜박이는 것을 막기 위해서이고,
 * 대신 국외 지역은 3D 건물이 없어진다 (작전 지역이 국내라 받아들인 트레이드오프).
 * 외부 모듈을 import 하지 않는다 (node --test 로 시험: app/tests/buildings.test.ts).
 */

/** 건물 타일 범위 (gateway/tools/build_buildings.py BOUNDS 와 같게): 서, 남, 동, 북 */
export const BLD_BOUNDS: [number, number, number, number] = [124, 33, 132, 39];
/** 건물 타일은 단계 14 만 있다 (gateway/gateway/buildings.py ZOOM) */
export const BLD_ZOOM = 14;

export const bldUrlTemplate = (origin: string) => `${origin}/tiles/bld/{z}/{x}/{y}`;

type Vis = 'visible' | 'none';

export function buildingVisibility(view3d: boolean, national: boolean): { 'building-3d': Vis; 'building-kr-3d': Vis } {
  return {
    'building-3d': view3d && !national ? 'visible' : 'none',
    'building-kr-3d': view3d && national ? 'visible' : 'none',
  };
}

/** 오프라인 받기용 건물 타일 범위 { z, x0, x1, y0, y1 }: 단계 14 하나, 받는 단계가 14 미만이거나 자료 범위 밖이면 없음 */
export function bldRanges(bbox: [number, number, number, number], maxZoom: number): { z: number; x0: number; x1: number; y0: number; y1: number }[] {
  const w = Math.max(bbox[0], BLD_BOUNDS[0]), s = Math.max(bbox[1], BLD_BOUNDS[1]);
  const e = Math.min(bbox[2], BLD_BOUNDS[2]), n = Math.min(bbox[3], BLD_BOUNDS[3]);
  if (maxZoom < BLD_ZOOM || w >= e || s >= n) return [];
  const z = BLD_ZOOM, N = 2 ** z;
  const tx = (lon: number) => Math.floor(((lon + 180) / 360) * N);
  const ty = (lat: number) => {
    const r = (lat * Math.PI) / 180;
    return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * N);
  };
  return [{ z, x0: tx(w), x1: tx(e), y0: ty(n), y1: ty(s) }];
}
