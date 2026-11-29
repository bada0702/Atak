/**
 * 고도 타일 주소와 단계 (지도·등고선·오프라인 받기가 함께 쓴다).
 *
 * 주소에 자료 판(DEM_VERSION)을 붙인다: 30m(GLO-30)로 바뀌기 전 단말에 저장된 GEBCO 타일(같은 경로)을
 * 서비스 워커·오프라인 저장소가 다시 내주지 않게 하기 위해서다. 게이트웨이는 이 값을 보지 않는다.
 * 외부 모듈을 import 하지 않는다 (node --test 로 시험: app/tests/demTiles.test.ts).
 */

/** 고도 타일 최대 단계 (gateway/gateway/dem.py MAX_ZOOM 과 같게) */
export const DEM_MAX_ZOOM = 12;
/** 등고선을 그리기 시작하는 단계 */
export const CONTOUR_MIN_ZOOM = 11;
/** 고도 자료 판: 1 = GEBCO(약 460m), 2 = GLO-30(약 30m) 우선, 3 = 고도 자료 없이 만든 평평한 타일 버림 */
export const DEM_VERSION = 3;
/** 고도 타일이 있는 범위 [서, 남, 동, 북] */
export const DEM_BOUNDS: [number, number, number, number] = [119.5, 31.0, 133.5, 41.8];

export const demUrlTemplate = (origin: string) => `${origin}/tiles/dem/{z}/{x}/{y}?v=${DEM_VERSION}`;
export const demTileUrl = (origin: string, z: number, x: number, y: number) => `${origin}/tiles/dem/${z}/${x}/${y}?v=${DEM_VERSION}`;

/** 지금 판보다 앞서 받은 지역은 지형(고도)을 다시 받아야 등고선이 나온다 */
export function demNeedsRefresh(area: { layers: string[]; demV?: number }): boolean {
  return area.layers.includes('dem') && area.demV !== DEM_VERSION;
}
