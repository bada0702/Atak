import type { StyleSpecification } from 'maplibre-gl';

/**
 * 어두운 해도풍 지도. ATHENA 의 오프라인 벡터 타일(asia.mbtiles, OpenMapTiles 스키마)과
 * 위성 타일(한반도)을 게이트웨이를 거쳐 받는다. 글자 폰트(glyph)를 받지 않도록 지명은 그리지 않는다.
 */
export function buildStyle(origin: string): StyleSpecification {
  return {
    version: 8,
    sources: {
      omt: {
        type: 'vector', tiles: [`${origin}/tiles/vector/{z}/{x}/{y}`], minzoom: 0, maxzoom: 14,
        attribution: '© OpenMapTiles © OpenStreetMap contributors',
      },
      sat: {
        type: 'raster', tiles: [`${origin}/tiles/sat/{z}/{x}/{y}`], tileSize: 256, minzoom: 6, maxzoom: 14,
        bounds: [124, 33, 132, 39], attribution: 'Esri, Maxar, Earthstar Geographics',
      },
    },
    layers: [
      { id: 'land', type: 'background', paint: { 'background-color': '#111821' } },
      { id: 'landcover', type: 'fill', source: 'omt', 'source-layer': 'landcover', paint: { 'fill-color': '#141d27', 'fill-opacity': 0.7 } },
      { id: 'landuse', type: 'fill', source: 'omt', 'source-layer': 'landuse', minzoom: 9, paint: { 'fill-color': '#17212c', 'fill-opacity': 0.6 } },
      { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': '#05121f', 'fill-antialias': true, 'fill-outline-color': '#123552' } },
      { id: 'waterway', type: 'line', source: 'omt', 'source-layer': 'waterway', minzoom: 8, paint: { 'line-color': '#0c2741', 'line-width': 1 } },
      {
        id: 'sat', type: 'raster', source: 'sat', layout: { visibility: 'none' },
        paint: { 'raster-opacity': 0.92, 'raster-saturation': -0.35, 'raster-brightness-max': 0.78 },
      },
      {
        id: 'roads', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 9,
        filter: ['!=', ['get', 'class'], 'ferry'],
        paint: { 'line-color': '#223040', 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.4, 14, 1.6] },
      },
      {
        id: 'ferry', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 7,
        filter: ['==', ['get', 'class'], 'ferry'],
        paint: { 'line-color': '#1d5b7a', 'line-width': 0.8, 'line-dasharray': [3, 3] },
      },
      { id: 'building', type: 'fill', source: 'omt', 'source-layer': 'building', minzoom: 13, paint: { 'fill-color': '#1b2633' } },
      {
        id: 'boundary', type: 'line', source: 'omt', 'source-layer': 'boundary',
        filter: ['<=', ['get', 'admin_level'], 4],
        paint: { 'line-color': '#41536a', 'line-width': 0.9, 'line-dasharray': [3, 2] },
      },
    ],
  };
}
