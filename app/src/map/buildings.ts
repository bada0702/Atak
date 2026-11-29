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
