import mlcontour from 'maplibre-contour';
import { addProtocol } from 'maplibre-gl';

/**
 * 등고선: 게이트웨이 고도 타일(/tiles/dem, Terrarium)에서 단말이 등고선 벡터 타일을 만든다 (maplibre-contour).
 *
 * - 1:50,000 지형도 기준: 계곡선 100m(단계 11부터), 주곡선 20m(단계 12부터). 간곡선(10m)은 그리지 않는다.
 * - 고도 타일은 로그인이 필요하다. maplibre-contour 의 Web Worker 모드는 요청 헤더를 바꿀 수 없어서,
 *   화면 스레드에서 돌리며 타일 요청(getTile)을 직접 해 Authorization 헤더를 붙인다.
 *   요청은 서비스 워커를 거치므로 오프라인으로 받아 둔 고도 타일도 그대로 쓴다.
 */

/** 고도 타일 최대 단계 (gateway/gateway/dem.py MAX_ZOOM 과 같게) */
export const DEM_MAX_ZOOM = 12;
/** 등고선을 그리기 시작하는 단계 */
export const CONTOUR_MIN_ZOOM = 11;

export function contourSource(origin: string, token: () => string): { setup(): void; tilesUrl: string } {
  const demSource = new mlcontour.DemSource({
    url: `${origin}/tiles/dem/{z}/{x}/{y}`,
    encoding: 'terrarium',
    maxzoom: DEM_MAX_ZOOM,
    worker: false,
  });
  const manager = demSource.manager as InstanceType<typeof mlcontour.LocalDemManager>;
  manager.getTile = async (url, abortController) => {
    const res = await fetch(url, { signal: abortController.signal, headers: { Authorization: `Bearer ${token()}` } });
    if (!res.ok) throw Object.assign(new Error(`고도 타일 ${res.status}: ${url}`), { status: res.status });
    return { data: await res.blob(), expires: res.headers.get('expires') || undefined, cacheControl: res.headers.get('cache-control') || undefined };
  };
  return {
    setup: () => demSource.setupMaplibre({ addProtocol }),
    tilesUrl: demSource.contourProtocolUrl({
      thresholds: { [CONTOUR_MIN_ZOOM]: [100, 100], 12: [20, 100] },
      elevationKey: 'ele',
      levelKey: 'level',
      contourLayer: 'contours',
    }),
  };
}
