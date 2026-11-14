import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { AttributionControl, Map as MLMap, Marker, setWorkerUrl, type GeoJSONSource } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// MapLibre v6 는 워커를 별도 모듈로 불러온다. 번들 후에도 찾을 수 있게 파일로 내보내 주소를 알려 준다.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { circle, destination, type Fix } from '../geo';
import { statusOf, type Ao, type MediaReport, type Target } from '../types';
import { buildStyle } from './style';
import { iconKey, isLob } from './ntds';
import { ensureImages, labelKey, RING_KEY } from './symbols';

setWorkerUrl(workerUrl);

export interface MapHandle {
  flyTo(lon: number, lat: number, zoom?: number): void;
  easeTo(lon: number, lat: number): void;
  jumpTo(lon: number, lat: number, zoom: number): void;
  /** 점들이 모두 보이게 맞춘다 [lon, lat][] */
  fitPoints(pts: [number, number][]): void;
  resetNorth(): void;
  zoomBy(delta: number): void;
}

export interface MapViewState { zoom: number; bearing: number; lat: number }
export type LngLat = [number, number];

interface Props {
  token: string;
  targets: Target[];
  me: Fix | null;
  ao: Ao | null;
  selectedId: string | null;
  base: 'vector' | 'sat';
  /** 지도 위를 덮는 패널(다이얼·상황 요약) 만큼 비워 두고 가운데를 맞춘다 */
  padding: { left: number; right: number; top: number; bottom: number };
  measuring: boolean;
  measure: LngLat[];
  bloodhoundLine?: [LngLat, LngLat] | null;
  markers?: { id: string; lat: number; lon: number; label: string; type: string }[];
  mediaReports?: MediaReport[];
  droppingPin?: boolean;
  droppingHostile?: boolean;
  onSelect(id: string | null): void;
  /** 사용자가 지도를 끌었다 (추적 고정 해제용) */
  onUserMove(): void;
  onView(v: MapViewState): void;
  onMeasurePoint(p: LngLat): void;
  onDropPinClick?(pt: LngLat): void;
  onDropHostileClick?(pt: LngLat): void;
  onMediaClick?(report: MediaReport): void;
  /** ATHENA 부호 정의가 바뀌면 다시 그린다 */
  symbolsVersion: number;
}

const PRIORITY: Record<string, number> = { enemy: 4, danger: 3, unidentified: 2, neutral: 1, friendly: 0 };
// ATHENA useTargetLayer 의 라벨 우선순위: 적 1 · 미상 2 · 중립 등 3 · 아군 4 (작을수록 먼저 자리를 잡는다)
const labelPrio = (t: Target) => t.status === 'enemy' ? 1 : !t.status || t.status === 'unidentified' ? 2 : t.status === 'friendly' ? 4 : 3;
/** ATHENA 속향벡터: 6분 길이, 1분 눈금 (ECDIS 관례) */
const VECTOR_HOURS = 0.1;
const VECTOR_TICKS = 6;
/** ATHENA 방위선(EW/ASW): speed 가 거리(km), 기본 200km */
const BEARING_STEP_KM = 5;
/** ATHENA 심볼 크기 축소 (NearFarScalar 200km→1.0, 4000km→0.55 에 대응하는 줌) */
const ICON_SIZE = ['interpolate', ['linear'], ['zoom'], 4, 0.55, 8, 1] as unknown as number;
const TAP_PX = 16;

type FC = GeoJSON.FeatureCollection;
const fc = (features: GeoJSON.Feature[]): FC => ({ type: 'FeatureCollection', features });

function targetData(targets: Target[]): FC {
  return fc(targets.map(t => ({
    type: 'Feature', geometry: { type: 'Point', coordinates: [t.longitude, t.latitude] },
    properties: { id: t.id, icon: iconKey(t), label: labelKey(t), rank: PRIORITY[t.status || ''] ?? 1, prio: labelPrio(t) },
  })));
}

/** ATHENA updateVector 와 같은 선: 속향벡터(1분 눈금) · 방위선(대권, 점선) */
function vectorData(targets: Target[]): FC {
  const out: GeoJSON.Feature[] = [];
  for (const t of targets) {
    const speed = Number(t.speed) || 0;
    const lob = isLob(t.type);
    const lengthNm = lob ? (speed || 200) / 1.852 : speed * VECTOR_HOURS;
    if (lengthNm <= 0) continue;
    const heading = Number(t.heading) || 0;
    const coords: [number, number][] = [[t.longitude, t.latitude]];
    if (lob) {
      const steps = Math.min(128, Math.max(2, Math.ceil((lengthNm * 1.852) / BEARING_STEP_KM)));
      for (let i = 1; i <= steps; i++) coords.push(destination(t.latitude, t.longitude, heading, (lengthNm * i) / steps));
    } else {
      const tick = Math.max(0.06 / 1.852, lengthNm * 0.05);
      for (let m = 1; m <= VECTOR_TICKS; m++) {
        const p = destination(t.latitude, t.longitude, heading, (lengthNm * m) / VECTOR_TICKS);
        coords.push(p);
        if (m === VECTOR_TICKS) break;
        coords.push(destination(p[1], p[0], heading - 90, tick), destination(p[1], p[0], heading + 90, tick), p);
      }
    }
    out.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: { color: statusOf(t).color, lob } });
  }
  return fc(out);
}

const MapView = forwardRef<MapHandle, Props>(function MapView(props, ref) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MLMap | null>(null);
  const meMarker = useRef<Marker | null>(null);
  const [ready, setReady] = useState(false);
  const latest = useRef(props);
  latest.current = props;

  useImperativeHandle(ref, () => ({
    flyTo: (lon, lat, zoom) => mapRef.current?.flyTo({ center: [lon, lat], zoom: zoom ?? Math.max(mapRef.current.getZoom(), 10), speed: 1.6 }),
    easeTo: (lon, lat) => mapRef.current?.easeTo({ center: [lon, lat], duration: 600 }),
    jumpTo: (lon, lat, zoom) => mapRef.current?.jumpTo({ center: [lon, lat], zoom }),
    fitPoints: pts => {
      if (!pts.length || !mapRef.current) return;
      const lons = pts.map(p => p[0]);
      const lats = pts.map(p => p[1]);
      mapRef.current.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]],
        { padding: 40, maxZoom: 11, duration: 0 });
    },
    resetNorth: () => mapRef.current?.resetNorth({ duration: 400 }),
    zoomBy: delta => mapRef.current?.zoomTo(mapRef.current.getZoom() + delta, { duration: 250 }),
  }), []);

  useEffect(() => {
    const ao = latest.current.ao;
    const map = new MLMap({
      container: container.current!,
      style: buildStyle(location.origin),
      center: ao ? [ao.lon, ao.lat] : [126.3, 37.2],
      zoom: ao ? 9 : 7,
      maxPitch: 0,
      attributionControl: false,
      // 지도 타일도 로그인한 단말만 받는다
      transformRequest: (url: string) => url.startsWith(`${location.origin}/tiles/`)
        ? { url, headers: { Authorization: `Bearer ${latest.current.token}` } }
        : { url },
    });
    mapRef.current = map;
    map.addControl(new AttributionControl({ compact: true }), 'bottom-left');
    map.touchZoomRotate.enableRotation();
    const report = () => latest.current.onView({ zoom: map.getZoom(), bearing: map.getBearing(), lat: map.getCenter().lat });

    map.on('load', () => {
      const empty = fc([]);
      for (const id of ['ao', 'accuracy', 'leaders', 'targets', 'selected', 'measure', 'bloodhound', 'markers', 'media']) map.addSource(id, { type: 'geojson', data: empty });
      map.addLayer({ id: 'ao', type: 'line', source: 'ao', paint: { 'line-color': '#22e3ff', 'line-opacity': 0.45, 'line-width': 1.2, 'line-dasharray': [4, 3] } });
      map.addLayer({ id: 'accuracy', type: 'fill', source: 'accuracy', paint: { 'fill-color': '#2b8cff', 'fill-opacity': 0.12, 'fill-outline-color': '#2b8cff' } });
      // ATAK 블러드하운드 인터셉트 유도 라인 (하늘색 점선)
      map.addLayer({ id: 'bloodhound-line', type: 'line', source: 'bloodhound',
        paint: { 'line-color': '#38bdf8', 'line-width': 2.5, 'line-dasharray': [3, 2] } });
      // ATHENA: 속향벡터 굵기 1·불투명도 0.75, 700km 이내에서만 · 방위선은 점선 0.85, 항상
      map.addLayer({ id: 'vectors', type: 'line', source: 'leaders', minzoom: 6, filter: ['!', ['get', 'lob']],
        paint: { 'line-color': ['get', 'color'], 'line-width': 1, 'line-opacity': 0.75 } });
      map.addLayer({ id: 'bearings', type: 'line', source: 'leaders', filter: ['get', 'lob'],
        paint: { 'line-color': ['get', 'color'], 'line-width': 1, 'line-opacity': 0.85, 'line-dasharray': [4, 3] } });
      // ATAK 전술 마커 핀 레이어
      map.addLayer({ id: 'markers-circle', type: 'circle', source: 'markers',
        paint: { 'circle-radius': 7, 'circle-color': ['get', 'color'], 'circle-stroke-width': 2, 'circle-stroke-color': '#ffffff' } });
      map.addLayer({ id: 'markers-label', type: 'symbol', source: 'markers',
        layout: { 'text-field': ['get', 'label'], 'text-size': 11, 'text-offset': [0, 1.2], 'text-anchor': 'top' },
        paint: { 'text-color': '#f8fafc', 'text-halo-color': '#020617', 'text-halo-width': 2 } });
      // ATAK 현장 사진/동영상 미디어 핀 레이어
      map.addLayer({ id: 'media-pins', type: 'circle', source: 'media',
        paint: { 'circle-radius': 9, 'circle-color': '#06b6d4', 'circle-stroke-width': 2.5, 'circle-stroke-color': '#ffffff' } });
      map.addLayer({ id: 'media-labels', type: 'symbol', source: 'media',
        layout: { 'text-field': ['get', 'label'], 'text-size': 11, 'text-offset': [0, 1.3], 'text-anchor': 'top' },
        paint: { 'text-color': '#22d3ee', 'text-halo-color': '#020617', 'text-halo-width': 2 } });
      map.addLayer({ id: 'selected', type: 'symbol', source: 'selected', layout: {
        'icon-image': RING_KEY, 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      } });
      // 라벨은 심볼 아래(ATHENA 기본 자리), 겹치면 우선순위가 낮은 것부터 숨긴다
      map.addLayer({ id: 'labels', type: 'symbol', source: 'targets', layout: {
        'icon-image': ['get', 'label'], 'icon-anchor': 'top', 'icon-offset': [0, 16.5],
        'icon-allow-overlap': false, 'symbol-sort-key': ['get', 'prio'], 'icon-padding': 1,
      } });
      // 심볼은 항상 보이고, 라벨이 심볼을 덮지 못하게 자리만 차지한다 (위 레이어가 먼저 배치된다)
      map.addLayer({ id: 'targets', type: 'symbol', source: 'targets', layout: {
        'icon-image': ['get', 'icon'], 'icon-size': ICON_SIZE, 'icon-allow-overlap': true, 'icon-ignore-placement': false,
        'icon-anchor': 'center', 'symbol-sort-key': ['get', 'rank'], 'icon-padding': 0,
      } });
      map.addLayer({ id: 'measure-line', type: 'line', source: 'measure', filter: ['==', ['geometry-type'], 'LineString'],
        paint: { 'line-color': '#f5b94a', 'line-width': 2, 'line-dasharray': [3, 2] } });
      map.addLayer({ id: 'measure-pt', type: 'circle', source: 'measure', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': 5, 'circle-color': '#f5b94a', 'circle-stroke-color': '#04070b', 'circle-stroke-width': 2 } });
      setReady(true);
      report();
    });

    map.on('click', e => {
      if (latest.current.droppingHostile && latest.current.onDropHostileClick) {
        latest.current.onDropHostileClick([e.lngLat.lng, e.lngLat.lat]);
        return;
      }
      if (latest.current.droppingPin && latest.current.onDropPinClick) {
        latest.current.onDropPinClick([e.lngLat.lng, e.lngLat.lat]);
        return;
      }
      if (latest.current.measuring) {
        latest.current.onMeasurePoint([e.lngLat.lng, e.lngLat.lat]);
        return;
      }
      // 현장 사진/동영상 핀 클릭 감지
      const { x, y } = e.point;
      const mediaHits = map.queryRenderedFeatures([[x - TAP_PX, y - TAP_PX], [x + TAP_PX, y + TAP_PX]], { layers: ['media-pins'] });
      if (mediaHits.length && latest.current.onMediaClick && latest.current.mediaReports) {
        const id = mediaHits[0].properties?.id;
        const rep = latest.current.mediaReports.find(r => r.id === id);
        if (rep) {
          latest.current.onMediaClick(rep);
          return;
        }
      }
      // 장갑·흔들림을 고려해 넉넉한 범위로 표적을 고른다
      const hits = map.queryRenderedFeatures([[x - TAP_PX, y - TAP_PX], [x + TAP_PX, y + TAP_PX]], { layers: ['targets'] });
      latest.current.onSelect(hits.length ? String(hits[0].properties?.id) : null);
    });
    map.on('dragstart', () => latest.current.onUserMove());
    map.on('moveend', report);
    map.on('rotate', report);
    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, []);

  const source = (id: string) => mapRef.current?.getSource(id) as GeoJSONSource | undefined;

  useEffect(() => {
    mapRef.current?.setPadding(props.padding);
  }, [props.padding.left, props.padding.right, props.padding.top, props.padding.bottom]); // eslint-disable-line

  const drawSeq = useRef(0);
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const seq = ++drawSeq.current;
    const targets = props.targets;
    const selectedId = props.selectedId;
    // 심볼 그림을 먼저 준비하고 넣는다 (없는 그림을 가리키면 빈 칸으로 그려지므로)
    ensureImages(map, targets).then(() => {
      if (seq !== drawSeq.current || !mapRef.current) return;
      source('targets')?.setData(targetData(targets));
      source('leaders')?.setData(vectorData(targets));
      const sel = targets.find(t => t.id === selectedId);
      source('selected')?.setData(fc(sel ? [{ type: 'Feature', geometry: { type: 'Point', coordinates: [sel.longitude, sel.latitude] }, properties: {} }] : []));
    });
  }, [ready, props.targets, props.selectedId, props.symbolsVersion]);

  useEffect(() => {
    if (!ready) return;
    const ao = props.ao;
    source('ao')?.setData(fc(ao ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: circle(ao.lat, ao.lon, ao.radius_nm, 96) }, properties: {} }] : []));
  }, [ready, props.ao]);

  useEffect(() => {
    if (!ready) return;
    const pts = props.measure;
    source('measure')?.setData(fc([
      ...pts.map(p => ({ type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: p }, properties: {} })),
      ...(pts.length === 2 ? [{ type: 'Feature' as const, geometry: { type: 'LineString' as const, coordinates: pts }, properties: {} }] : []),
    ]));
    mapRef.current!.getCanvas().style.cursor = (props.measuring || props.droppingPin || props.droppingHostile) ? 'crosshair' : '';
  }, [ready, props.measure, props.measuring, props.droppingPin, props.droppingHostile]);

  useEffect(() => {
    if (!ready) return;
    const reps = props.mediaReports || [];
    source('media')?.setData(fc(reps.map(m => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [m.lon, m.lat] },
      properties: {
        id: m.id,
        label: (m.media_type === 'video' ? '🎬 ' : '📷 ') + (m.callsign || m.author_name),
      },
    }))));
  }, [ready, props.mediaReports]);

  useEffect(() => {
    if (!ready) return;
    const bh = props.bloodhoundLine;
    source('bloodhound')?.setData(fc(bh ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: bh }, properties: {} }] : []));
  }, [ready, props.bloodhoundLine]);

  useEffect(() => {
    if (!ready) return;
    const mks = props.markers || [];
    const colorMap: Record<string, string> = {
      hostile: '#ef4444', lz: '#22c55e', rp: '#3b82f6', danger: '#f97316', poi: '#eab308',
    };
    source('markers')?.setData(fc(mks.map(m => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [m.lon, m.lat] },
      properties: { label: m.label, color: colorMap[m.type] || '#38bdf8' },
    }))));
  }, [ready, props.markers]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    map.setLayoutProperty('sat', 'visibility', props.base === 'sat' ? 'visible' : 'none');
  }, [ready, props.base]);

  useEffect(() => {
    const map = mapRef.current;
    const me = props.me;
    if (!ready || !map) return;
    source('accuracy')?.setData(fc(me ? [{
      type: 'Feature', geometry: { type: 'Polygon', coordinates: [circle(me.lat, me.lon, me.accuracy / 1852, 40)] }, properties: {},
    }] : []));
    if (!me) {
      meMarker.current?.remove();
      meMarker.current = null;
      return;
    }
    if (!meMarker.current) {
      const el = document.createElement('div');
      el.className = 'me-marker';
      el.innerHTML = '<div class="me-cone"></div><div class="me-dot"></div>';
      meMarker.current = new Marker({ element: el, rotationAlignment: 'map' }).setLngLat([me.lon, me.lat]).addTo(map);
    }
    meMarker.current.setLngLat([me.lon, me.lat]);
    meMarker.current.getElement().classList.toggle('has-heading', me.heading != null);
    if (me.heading != null) meMarker.current.setRotation(me.heading);
  }, [ready, props.me]);

  return <div ref={container} className="map-root" />;
});

export default MapView;
