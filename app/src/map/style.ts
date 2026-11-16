import type { StyleSpecification } from 'maplibre-gl';

/**
 * 어두운 해도풍 지도. ATHENA 의 오프라인 벡터 타일(asia.mbtiles, OpenMapTiles 스키마)과
 * 위성 타일(한반도)을 게이트웨이를 거쳐 받는다. 글자 폰트(glyph)를 받지 않도록 지명은 그리지 않는다.
 * 바탕은 전술(어두움) · OSM(밝음, 같은 벡터 타일) · 위성 세 가지.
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
      // 3D 지형: 게이트웨이가 ATHENA GEBCO 고도 격자(약 460m)로 만든 Terrarium 타일. 지형용·음영용 소스를 나눈다 (MapLibre 권장)
      dem: {
        type: 'raster-dem', tiles: [`${origin}/tiles/dem/{z}/{x}/{y}`], tileSize: 256, encoding: 'terrarium',
        minzoom: 0, maxzoom: DEM_MAX_ZOOM, bounds: DEM_BOUNDS, attribution: 'GEBCO 2026',
      },
      'dem-hs': {
        type: 'raster-dem', tiles: [`${origin}/tiles/dem/{z}/{x}/{y}`], tileSize: 256, encoding: 'terrarium',
        minzoom: 0, maxzoom: DEM_MAX_ZOOM, bounds: DEM_BOUNDS,
      },
    },
    layers: [
      { id: 'land', type: 'background', paint: { 'background-color': '#1b1d1e' } },
      { id: 'landcover', type: 'fill', source: 'omt', 'source-layer': 'landcover', paint: { 'fill-color': '#202324', 'fill-opacity': 0.7 } },
      { id: 'landuse', type: 'fill', source: 'omt', 'source-layer': 'landuse', minzoom: 9, paint: { 'fill-color': '#232627', 'fill-opacity': 0.6 } },
      { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': '#0a0c0d', 'fill-antialias': true, 'fill-outline-color': '#2a2f31' } },
      { id: 'waterway', type: 'line', source: 'omt', 'source-layer': 'waterway', minzoom: 8, paint: { 'line-color': '#121516', 'line-width': 1 } },
      {
        id: 'sat', type: 'raster', source: 'sat', layout: { visibility: 'none' },
        paint: { 'raster-opacity': 0.92, 'raster-saturation': -0.75, 'raster-brightness-max': 0.62 },
      },
      {
        id: 'roads', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 9,
        filter: ['!=', ['get', 'class'], 'ferry'],
        paint: { 'line-color': '#3a3f42', 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.4, 14, 1.6] },
      },
      {
        id: 'ferry', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 7,
        filter: ['==', ['get', 'class'], 'ferry'],
        paint: { 'line-color': '#33474d', 'line-width': 0.8, 'line-dasharray': [3, 3] },
      },
      { id: 'building', type: 'fill', source: 'omt', 'source-layer': 'building', minzoom: 13, paint: { 'fill-color': '#2a2e30' } },
      {
        id: 'boundary', type: 'line', source: 'omt', 'source-layer': 'boundary',
        filter: ['<=', ['get', 'admin_level'], 4],
        paint: { 'line-color': '#555b60', 'line-width': 0.9, 'line-dasharray': [3, 2] },
      },
      ...OSM_STYLE_LAYERS,
      // ── 3D 전용 (평소에는 숨김) ──
      {
        id: 'hillshade', type: 'hillshade', source: 'dem-hs', layout: { visibility: 'none' },
        paint: { 'hillshade-exaggeration': 0.45, 'hillshade-shadow-color': '#000000', 'hillshade-highlight-color': '#ffffff', 'hillshade-accent-color': '#000000' },
      },
      {
        id: 'building-3d', type: 'fill-extrusion', source: 'omt', 'source-layer': 'building', minzoom: 13, layout: { visibility: 'none' },
        paint: {
          'fill-extrusion-color': '#7d868c',
          'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 6],
          'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
          'fill-extrusion-opacity': 0.85,
        },
      },
    ],
  };
}

/** 지형 고도 타일 범위 (gateway/gateway/dem.py, depth_i16.json 과 같게) */
export const DEM_MAX_ZOOM = 11;
const DEM_BOUNDS: [number, number, number, number] = [119.5, 31.0, 133.5, 41.8];
/** 3D 에서만 보이는 층 */
export const LAYERS_3D = ['hillshade', 'building-3d'];

/* ── OSM (밝은 지도) ──
   ATHENA v4 와 같은 방식: 인터넷 타일이 아니라 같은 오프라인 벡터 타일(asia.mbtiles)을 OSM 색으로 그린다.
   색은 v4 src/map/vectorTileProvider.ts 의 OSM 테마를 그대로 옮겼다. 통신이 끊겨도 보인다. */
const none = 'rgba(0,0,0,0)';
const cls = ['coalesce', ['get', 'subclass'], ['get', 'class'], ''] as const;

const OSM_STYLE_LAYERS: StyleSpecification['layers'] = [
  { id: 'osm-bg', type: 'background', layout: { visibility: 'none' }, paint: { 'background-color': '#f2efe9' } },
  {
    id: 'osm-landcover', type: 'fill', source: 'omt', 'source-layer': 'landcover', layout: { visibility: 'none' },
    paint: {
      'fill-color': ['match', cls, ['wood', 'forest'], '#add19e', ['grass', 'grassland', 'meadow', 'park', 'golf_course'], '#cdebb0', 'farmland', '#f2f2e7', ['beach', 'sand'], '#f5e9c6', none] as never,
      'fill-opacity': ['match', cls, ['wood', 'forest'], 0.8, ['grass', 'grassland', 'meadow', 'park', 'golf_course'], 0.7, 1] as never,
    },
  },
  {
    id: 'osm-landuse', type: 'fill', source: 'omt', 'source-layer': 'landuse', layout: { visibility: 'none' },
    paint: {
      'fill-color': ['match', ['get', 'class'], 'residential', '#e4e4e4', ['industrial', 'railway'], '#dfd1d6', 'military', '#f3d8d8', none] as never,
      'fill-opacity': ['match', ['get', 'class'], ['industrial', 'railway'], 0.6, 'military', 0.4, 1] as never,
    },
  },
  { id: 'osm-park', type: 'fill', source: 'omt', 'source-layer': 'park', layout: { visibility: 'none' }, paint: { 'fill-color': '#cdebb0', 'fill-opacity': 0.6 } },
  { id: 'osm-water', type: 'fill', source: 'omt', 'source-layer': 'water', layout: { visibility: 'none' }, paint: { 'fill-color': '#aad3df' } },
  { id: 'osm-waterway', type: 'line', source: 'omt', 'source-layer': 'waterway', layout: { visibility: 'none' }, paint: { 'line-color': '#aad3df', 'line-width': 1, 'line-opacity': 0.8 } },
  {
    id: 'osm-boundary', type: 'line', source: 'omt', 'source-layer': 'boundary', layout: { visibility: 'none' },
    filter: ['!=', ['get', 'maritime'], 1],
    paint: { 'line-color': '#ac7bac', 'line-width': 0.8, 'line-opacity': 0.6, 'line-dasharray': [2, 4] },
  },
  {
    id: 'osm-rail', type: 'line', source: 'omt', 'source-layer': 'transportation', layout: { visibility: 'none' },
    filter: ['==', ['get', 'class'], 'rail'],
    paint: { 'line-color': '#bbbbbb', 'line-width': 0.8, 'line-opacity': 0.7, 'line-dasharray': [3, 2] },
  },
  {
    id: 'osm-roads', type: 'line', source: 'omt', 'source-layer': 'transportation', layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
    filter: ['any',
      ['match', ['get', 'class'], ['motorway', 'motorway_construction', 'trunk', 'primary'], true, false],
      ['all', ['>=', ['zoom'], 10], ['match', ['get', 'class'], ['secondary', 'tertiary'], true, false]],
    ] as never,
    paint: {
      'line-color': ['match', ['get', 'class'], ['motorway', 'motorway_construction'], '#e892a2', ['trunk', 'primary'], '#fcd6a4', '#ffffff'] as never,
      // 줌 보간은 식의 맨 바깥에 한 번만 둘 수 있다
      'line-width': ['interpolate', ['linear'], ['zoom'],
        8, ['match', ['get', 'class'], ['motorway', 'motorway_construction'], 1.2, ['trunk', 'primary'], 1, 0.6],
        14, ['match', ['get', 'class'], ['motorway', 'motorway_construction'], 4, ['trunk', 'primary'], 3, 2]] as never,
    },
  },
  { id: 'osm-building', type: 'fill', source: 'omt', 'source-layer': 'building', minzoom: 13, layout: { visibility: 'none' }, paint: { 'fill-color': '#d9d0c9', 'fill-opacity': 0.7 } },
];

/** OSM 바탕을 이루는 레이어 (켜고 끄기용) */
export const OSM_LAYER_IDS = OSM_STYLE_LAYERS.map(l => l.id);
