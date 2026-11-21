import { useEffect, useMemo, useRef } from 'react';
import { Map as MLMap, Popup, setWorkerUrl, type GeoJSONSource, type MapGeoJSONFeature } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { buildStyle } from '../map/style';
import { activeSos } from '../core/tactical';
import { statusOf, targetLabel } from '../types';
import { fmt, pointOf, useAdmin } from './data';

setWorkerUrl(workerUrl);

/**
 * 상황 지도: ATHENA 전체 표적(상태 색) · 모바일 표적·도형 · 팀원 위치 · 진행 중 SOS.
 * 지도는 한 번만 만들고, 자료가 바뀌면 GeoJSON 소스만 바꾼다.
 */
type FC = GeoJSON.FeatureCollection;
const empty: FC = { type: 'FeatureCollection', features: [] };

export default function Situation() {
  const d = useAdmin();
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<MLMap | null>(null);
  const ready = useRef(false);
  const latest = useRef<Record<string, FC>>({});
  const token = useRef(d.token);
  token.current = d.token;

  const data = useMemo(() => {
    const athena: FC = { type: 'FeatureCollection', features: d.targets.map(t => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: [t.longitude, t.latitude] },
      properties: { color: statusOf(t).color, label: targetLabel(t), info: `ATHENA ${targetLabel(t)} · ${statusOf(t).ko}${t.speed != null ? ` · ${t.speed}kn` : ''}` },
    })) };
    const objs = Object.values(d.objects);
    const mobile: FC = { type: 'FeatureCollection', features: objs
      .filter(o => ['marker', 'contact', 'line', 'area'].includes(o.kind) && o.data.geom)
      .map(o => ({ type: 'Feature', geometry: o.data.geom as GeoJSON.Geometry,
        properties: { label: String(o.data.label || o.data.tn || ''), info: `모바일 ${o.data.label || o.data.tn || o.kind} · ${o.callsign || o.author_name} · ${fmt(o.updated_at)}`, color: String(o.data.color || '#f5b94a') } })) };
    const team: FC = { type: 'FeatureCollection', features: d.positions.map(p => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: [p.lon, p.lat] },
      properties: { label: p.callsign || p.display_name, stale: Date.now() - p.t > 180_000 ? 1 : 0,
        info: `${p.callsign || p.display_name} · ${d.unitName(p.unit_id)} · ${new Date(p.t).toLocaleTimeString('ko-KR', { hour12: false })}` },
    })) };
    const sos: FC = { type: 'FeatureCollection', features: objs.filter(activeSos).flatMap(o => {
      const pt = pointOf(o);
      return pt ? [{ type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: pt },
        properties: { label: `SOS ${o.callsign || o.author_name}`, info: `SOS ${o.callsign || o.author_name} · ${o.data.rescue ? `구조팀 ${(o.data.rescue as { unit_name: string }).unit_name} 출동` : '미조치'}` } }] : [];
    }) };
    return { athena, mobile, team, sos };
  }, [d.targets, d.objects, d.positions, d]);

  useEffect(() => {
    const m = new MLMap({
      container: box.current!, style: buildStyle(location.origin), center: [125.95, 37.45], zoom: 8, attributionControl: false,
      transformRequest: url => url.startsWith(`${location.origin}/tiles/`) ? { url, headers: { Authorization: `Bearer ${token.current}` } } : { url },
    });
    map.current = m;
    m.on('load', () => {
      for (const id of ['mobile', 'athena', 'team', 'sos']) m.addSource(id, { type: 'geojson', data: empty });
      m.addLayer({ id: 'mobile-area', type: 'fill', source: 'mobile', filter: ['==', '$type', 'Polygon'], paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.15 } });
      m.addLayer({ id: 'mobile-line', type: 'line', source: 'mobile', filter: ['!=', '$type', 'Point'], paint: { 'line-color': ['get', 'color'], 'line-width': 2 } });
      m.addLayer({ id: 'mobile-pt', type: 'circle', source: 'mobile', filter: ['==', '$type', 'Point'], paint: { 'circle-radius': 6, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#000', 'circle-stroke-width': 1 } });
      m.addLayer({ id: 'athena-pt', type: 'circle', source: 'athena', paint: { 'circle-radius': 6, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 1 } });
      m.addLayer({ id: 'team-pt', type: 'circle', source: 'team', paint: { 'circle-radius': 5, 'circle-color': '#22e3ff', 'circle-opacity': ['case', ['==', ['get', 'stale'], 1], 0.35, 1], 'circle-stroke-color': '#003', 'circle-stroke-width': 1 } });
      m.addLayer({ id: 'sos-pt', type: 'circle', source: 'sos', paint: { 'circle-radius': 12, 'circle-color': 'rgba(255,60,60,0.25)', 'circle-stroke-color': '#ff3b3b', 'circle-stroke-width': 3 } });
      ready.current = true;
      for (const [id, fc] of Object.entries(latest.current)) (m.getSource(id) as GeoJSONSource).setData(fc);
    });
    const popup = new Popup({ closeButton: false, offset: 10 });
    for (const layer of ['athena-pt', 'mobile-pt', 'team-pt', 'sos-pt', 'mobile-line', 'mobile-area']) {
      m.on('click', layer, e => {
        const f = e.features?.[0] as MapGeoJSONFeature | undefined;
        if (f) popup.setLngLat(e.lngLat).setText(String(f.properties.info || '')).addTo(m);
      });
      m.on('mouseenter', layer, () => { m.getCanvas().style.cursor = 'pointer'; });
      m.on('mouseleave', layer, () => { m.getCanvas().style.cursor = ''; });
    }
    // 숨겨져 있다가 보이면 크기를 다시 잰다
    const ro = new ResizeObserver(() => m.resize());
    ro.observe(box.current!);
    return () => { ro.disconnect(); m.remove(); map.current = null; ready.current = false; };
  }, []);

  useEffect(() => {
    latest.current = data;  // 지도가 아직 준비 전이면 load 에서 넣는다
    const m = map.current;
    if (!m || !ready.current) return;
    for (const [id, fc] of Object.entries(data)) (m.getSource(id) as GeoJSONSource | undefined)?.setData(fc);
  }, [data]);

  useEffect(() => {
    if (d.focusAt) map.current?.flyTo({ center: [d.focusAt.lon, d.focusAt.lat], zoom: 13 });
  }, [d.focusAt]);

  const sos = Object.values(d.objects).filter(activeSos);
  return (
    <div className="ad-situation">
      <div ref={box} className="ad-map" />
      <aside className="ad-legend">
        <b>범례</b>
        <div><i style={{ background: '#ff4d4d', border: '1px solid #fff' }} /> ATHENA 표적 (상태 색)</div>
        <div><i style={{ background: '#f5b94a' }} /> 모바일 표적·도형</div>
        <div><i style={{ background: '#22e3ff' }} /> 팀원 (흐림 = 3분 넘게 보고 없음)</div>
        <div><i style={{ border: '2px solid #ff3b3b' }} /> 진행 중 SOS</div>
        {sos.length > 0 && <>
          <b>SOS {sos.length}건</b>
          {sos.map(o => {
            const pt = pointOf(o);
            return <button key={o.id} type="button" className="ad-link" onClick={() => pt && d.focus(pt[0], pt[1])}>{o.callsign || o.author_name} · {o.data.rescue ? '구조 출동' : '미조치'}</button>;
          })}
        </>}
      </aside>
    </div>
  );
}
