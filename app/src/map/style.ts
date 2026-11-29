import type { DataDrivenPropertyValueSpecification, StyleSpecification } from 'maplibre-gl';
import { BLD_BOUNDS, BLD_ZOOM, bldUrlTemplate } from './buildings';
import { CONTOUR_MIN_ZOOM, DEM_BOUNDS, DEM_MAX_ZOOM, demUrlTemplate } from './demTiles';
import { MAP_FONT, MAP_FONT_FACES } from './fonts';

/** 위성 타일이 있는 범위 [서, 남, 동, 북] */
export const SAT_BOUNDS: [number, number, number, number] = [124, 33, 132, 39];

/**
 * 어두운 해도풍 지도. ATHENA 의 오프라인 벡터 타일(asia.mbtiles, OpenMapTiles 스키마)과
 * 위성 타일(한반도)을 게이트웨이를 거쳐 받는다. 지명은 글꼴 서버 없이 앱에 든 한글 글꼴(fonts.ts)로 단말에서 그린다.
 * 바탕은 전술(어두움) · OSM(밝음, 같은 벡터 타일) · 위성 · 지형도(1:50,000 양식) 네 가지.
 */
export function buildStyle(origin: string, contourTiles?: string): StyleSpecification {
  return {
    version: 8,
    // 글자는 font-faces(앱에 든 글꼴)로 그린다. glyphs 주소는 스타일 규칙상 필요해서 두며, 게이트웨이는 빈 응답을 준다
    glyphs: `${origin}/glyphs/{fontstack}/{range}.pbf`,
    'font-faces': MAP_FONT_FACES,
    sources: {
      omt: {
        type: 'vector', tiles: [`${origin}/tiles/vector/{z}/{x}/{y}`], minzoom: 0, maxzoom: 14,
        attribution: '© OpenMapTiles © OpenStreetMap contributors',
      },
      sat: {
        type: 'raster', tiles: [`${origin}/tiles/sat/{z}/{x}/{y}`], tileSize: 256, minzoom: 6, maxzoom: 14,
        bounds: SAT_BOUNDS, attribution: 'Esri, Maxar, Earthstar Geographics',
      },
      // 3D 지형: 게이트웨이가 ATHENA GEBCO 고도 격자(약 460m)로 만든 Terrarium 타일. 지형용·음영용 소스를 나눈다 (MapLibre 권장)
      dem: {
        type: 'raster-dem', tiles: [demUrlTemplate(origin)], tileSize: 256, encoding: 'terrarium',
        minzoom: 0, maxzoom: DEM_MAX_ZOOM, bounds: DEM_BOUNDS, attribution: 'Copernicus GLO-30 · GEBCO 2026',
      },
      'dem-hs': {
        type: 'raster-dem', tiles: [demUrlTemplate(origin)], tileSize: 256, encoding: 'terrarium',
        minzoom: 0, maxzoom: DEM_MAX_ZOOM, bounds: DEM_BOUNDS,
      },
      // 등고선: contours.ts 가 고도 타일로 만든 벡터 타일 (지도 화면에서만 — 관리자 상황판은 넘기지 않는다)
      ...(contourTiles ? { contours: { type: 'vector' as const, tiles: [contourTiles], minzoom: CONTOUR_MIN_ZOOM, maxzoom: 15 } } : {}),
      // 3D 건물: 국가 건물 자료(단계 14 만). 게이트웨이에 자료가 없으면 204 라 비어 있고, MapView 가 OSM 건물을 쓴다
      bld: {
        type: 'vector', tiles: [bldUrlTemplate(origin)], minzoom: BLD_ZOOM, maxzoom: BLD_ZOOM, bounds: BLD_BOUNDS,
        attribution: '국토교통부 GIS건물통합정보',
      },
      // MGRS 격자: MapView 가 화면이 움직일 때 mgrsGrid.ts 로 채운다
      'mgrs-grid': { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
    },
    layers: [
      { id: 'land', type: 'background', paint: { 'background-color': '#1b1d1e' } },
      { id: 'landcover', type: 'fill', source: 'omt', 'source-layer': 'landcover', paint: { 'fill-color': '#202324', 'fill-opacity': 0.7 } },
      { id: 'landuse', type: 'fill', source: 'omt', 'source-layer': 'landuse', minzoom: 9, paint: { 'fill-color': '#232627', 'fill-opacity': 0.6 } },
      { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': '#0a0c0d', 'fill-antialias': true, 'fill-outline-color': '#2a2f31' } },
      { id: 'waterway', type: 'line', source: 'omt', 'source-layer': 'waterway', minzoom: 8, paint: { 'line-color': '#121516', 'line-width': 1 } },
      {
        id: 'sat', type: 'raster', source: 'sat', layout: { visibility: 'none' },
        paint: { 'raster-opacity': 0.92, 'raster-saturation': -0.2 },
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
      ...TOPO_STYLE_LAYERS,
      ...(contourTiles ? CONTOUR_STYLE_LAYERS : []),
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
      {
        id: 'building-kr-3d', type: 'fill-extrusion', source: 'bld', 'source-layer': 'building', minzoom: BLD_ZOOM, layout: { visibility: 'none' },
        paint: {
          'fill-extrusion-color': '#7d868c',
          'fill-extrusion-height': ['get', 'h'],
          'fill-extrusion-opacity': 0.85,
        },
      },
      ...GRID_STYLE_LAYERS,
      ...LABEL_LAYERS,
    ],
  };
}

/* ── 지명 (모든 바탕 공통, 맨 위) ──
   한글 이름(name:ko)이 있으면 그것, 없으면 현지 이름. 어두운 테두리를 둘러 전술·OSM·위성 어디서나 읽히게 한다. */
const NAME = ['coalesce', ['get', 'name:ko'], ['get', 'name']] as never;
const HALO = { 'text-halo-color': 'rgba(8, 10, 9, 0.85)', 'text-halo-width': 1.4, 'text-halo-blur': 0.4 };
// 뒤에 있는 층이 겹칠 때 먼저 자리를 잡는다: 건물번호 < 도로명 < 상호·시설 < 지명
const LABEL_LAYERS: StyleSpecification['layers'] = [
  {
    id: 'label-housenumber', type: 'symbol', source: 'omt', 'source-layer': 'housenumber', minzoom: 17,
    layout: { 'text-field': ['get', 'housenumber'] as never, 'text-font': [MAP_FONT], 'text-size': 10 },
    paint: { 'text-color': '#8a948f', ...HALO },
  },
  {
    id: 'label-road', type: 'symbol', source: 'omt', 'source-layer': 'transportation_name', minzoom: 14,
    filter: ['has', 'name'],
    layout: { 'text-field': NAME, 'text-font': [MAP_FONT], 'text-size': ['interpolate', ['linear'], ['zoom'], 14, 10, 17, 12] as never,
      'symbol-placement': 'line', 'symbol-spacing': 300 },
    paint: { 'text-color': '#c8cfcb', ...HALO },
  },
  {
    // 상호·학교·관공서 등 시설 이름 — 위치를 말로 특정할 때 쓴다. 중요도(rank)가 높은 것부터 자리를 잡는다
    id: 'label-poi', type: 'symbol', source: 'omt', 'source-layer': 'poi', minzoom: 15,
    filter: ['has', 'name'],
    layout: { 'text-field': NAME, 'text-font': [MAP_FONT], 'text-size': ['interpolate', ['linear'], ['zoom'], 15, 10.5, 18, 12.5] as never,
      'text-max-width': 7, 'symbol-sort-key': ['coalesce', ['get', 'rank'], 99] as never },
    paint: { 'text-color': '#e3d6b8', ...HALO },
  },
  {
    id: 'label-water', type: 'symbol', source: 'omt', 'source-layer': 'water_name', minzoom: 4,
    layout: { 'text-field': NAME, 'text-font': [MAP_FONT], 'text-size': ['interpolate', ['linear'], ['zoom'], 4, 11, 10, 13] as never, 'text-letter-spacing': 0.15, 'text-max-width': 8,
      'symbol-placement': 'point' },
    paint: { 'text-color': '#8fb3c4', ...HALO },
  },
  {
    id: 'label-peak', type: 'symbol', source: 'omt', 'source-layer': 'mountain_peak', minzoom: 11,
    filter: ['has', 'name'],
    layout: { 'text-field': ['concat', '▲ ', NAME] as never, 'text-font': [MAP_FONT], 'text-size': 11, 'text-anchor': 'top', 'text-offset': [0, 0.4] },
    paint: { 'text-color': '#c9b99a', ...HALO },
  },
  {
    id: 'label-place-minor', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 11,
    filter: ['match', ['get', 'class'], ['village', 'hamlet', 'suburb', 'quarter', 'neighbourhood', 'island'], true, false] as never,
    layout: { 'text-field': NAME, 'text-font': [MAP_FONT], 'text-size': ['interpolate', ['linear'], ['zoom'], 11, 11, 15, 13] as never, 'text-max-width': 7,
      'symbol-sort-key': ['coalesce', ['get', 'rank'], 99] as never },
    paint: { 'text-color': '#b9c1bd', ...HALO },
  },
  {
    id: 'label-place', type: 'symbol', source: 'omt', 'source-layer': 'place', minzoom: 3,
    filter: ['any',
      ['==', ['get', 'class'], 'country'],
      ['all', ['==', ['get', 'class'], 'city'], ['>=', ['zoom'], 5]],
      ['all', ['==', ['get', 'class'], 'town'], ['>=', ['zoom'], 8]],
    ] as never,
    layout: {
      'text-field': NAME, 'text-font': [MAP_FONT], 'text-max-width': 8,
      // 줌 보간은 식의 맨 바깥에 한 번만 둘 수 있다
      'text-size': ['interpolate', ['linear'], ['zoom'],
        5, ['match', ['get', 'class'], 'country', 15, 'city', 12, 11],
        12, ['match', ['get', 'class'], 'country', 15, 'city', 17, 13],
        14, ['match', ['get', 'class'], 'country', 15, 'city', 18, 14]] as never,
      'text-letter-spacing': ['match', ['get', 'class'], 'country', 0.2, 0.04] as never,
      'symbol-sort-key': ['coalesce', ['get', 'rank'], 99] as never,
    },
    paint: { 'text-color': ['match', ['get', 'class'], 'country', '#e8ece9', 'city', '#eef2ef', '#d4dad6'] as never, ...HALO },
  },
];

/* ── 등고선 (1:50,000: 계곡선 100m 굵게·고도 숫자, 주곡선 20m) ── 기본은 숨김, MapView 가 켠다 */
const CONTOUR_COLOR = '#a0643c';
const CONTOUR_STYLE_LAYERS: StyleSpecification['layers'] = [
  {
    id: 'contour-minor', type: 'line', source: 'contours', 'source-layer': 'contours', minzoom: 12, layout: { visibility: 'none' },
    filter: ['==', ['get', 'level'], 0],
    paint: { 'line-color': CONTOUR_COLOR, 'line-width': 0.6, 'line-opacity': 0.75 },
  },
  {
    id: 'contour-major', type: 'line', source: 'contours', 'source-layer': 'contours', minzoom: CONTOUR_MIN_ZOOM, layout: { visibility: 'none' },
    filter: ['>=', ['get', 'level'], 1],
    paint: { 'line-color': CONTOUR_COLOR, 'line-width': 1.2, 'line-opacity': 0.9 },
  },
  {
    id: 'contour-label', type: 'symbol', source: 'contours', 'source-layer': 'contours', minzoom: CONTOUR_MIN_ZOOM,
    filter: ['>=', ['get', 'level'], 1],
    layout: {
      visibility: 'none', 'symbol-placement': 'line', 'text-field': ['concat', ['to-string', ['get', 'ele']], 'm'] as never,
      'text-font': [MAP_FONT], 'text-size': 12, 'symbol-spacing': 280,
    },
    paint: { 'text-color': CONTOUR_COLOR, 'text-halo-color': 'rgba(247, 245, 238, 0.9)', 'text-halo-width': 1.2 },
  },
];
/** 등고선 층 (켜고 끄기용) */
export const CONTOUR_LAYERS = CONTOUR_STYLE_LAYERS.map(l => l.id);

/** 지형 고도 타일 범위 (gateway/gateway/dem.py, depth_i16.json 과 같게) */
export { DEM_MAX_ZOOM };

/* ── MGRS 격자 (1km·10km 방안) ── 색은 바탕에 따라 MapView 가 바꾼다 (gridPaint) */
const GRID_STYLE_LAYERS: StyleSpecification['layers'] = [
  {
    id: 'mgrs-line', type: 'line', source: 'mgrs-grid', filter: ['==', ['get', 'kind'], 'line'], layout: { visibility: 'none' },
    paint: { 'line-color': 'rgba(230, 236, 233, 0.5)', 'line-width': ['case', ['get', 'major'], 1.2, 0.6] as never },
  },
  {
    id: 'mgrs-label', type: 'symbol', source: 'mgrs-grid', filter: ['==', ['get', 'kind'], 'label'],
    layout: { visibility: 'none', 'text-field': ['get', 'text'] as never, 'text-font': [MAP_FONT], 'text-size': 11, 'text-anchor': 'bottom-left', 'text-offset': [0.3, -0.2] },
    paint: { 'text-color': '#e6ece9', ...HALO },
  },
];
export const GRID_LAYERS = GRID_STYLE_LAYERS.map(l => l.id);
/** 바탕별 격자 색: 밝은 지형도·OSM 은 흑색, 어두운 전술·위성은 밝은 색 */
export function gridPaint(light: boolean) {
  return light
    ? { line: 'rgba(20, 20, 20, 0.7)', text: '#141414', halo: 'rgba(255, 255, 255, 0.85)' }
    : { line: 'rgba(230, 236, 233, 0.5)', text: '#e6ece9', halo: 'rgba(8, 10, 9, 0.85)' };
}

/** 3D 에서만 보이는 층 (건물 층은 buildings.ts buildingVisibility 로 따로 켠다) */
export const LAYERS_3D = ['hillshade'];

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

/* ── 지형도 (1:50,000 지형도 관례 색) ──
   같은 오프라인 벡터 타일(OpenMapTiles 스키마)을 지형도 색으로 칠한다. 바탕 흰색 계열, 산림 녹색, 수계 청색,
   도로는 등급별 색(흑색 테두리 이중선), 소로 흑색 실선, 오솔길·임도 흑색 점선, 철도 흑백 사다리, 건물 흑색. */
const TOPO_ROAD_MAJOR = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary'];
const TOPO_STYLE_LAYERS: StyleSpecification['layers'] = [
  { id: 'topo-bg', type: 'background', layout: { visibility: 'none' }, paint: { 'background-color': '#f7f5ee' } },
  {
    id: 'topo-landcover', type: 'fill', source: 'omt', 'source-layer': 'landcover', layout: { visibility: 'none' },
    paint: {
      'fill-color': ['match', cls, ['wood', 'forest'], '#cfe3b4', ['grass', 'grassland', 'meadow', 'scrub', 'heath'], '#e4eed2',
        ['farmland', 'farm'], '#f3f0dc', ['beach', 'sand'], '#f1e6c4', ['wetland', 'marsh', 'swamp'], '#d9ecef', none] as never,
    },
  },
  {
    id: 'topo-landuse', type: 'fill', source: 'omt', 'source-layer': 'landuse', minzoom: 10, layout: { visibility: 'none' },
    paint: { 'fill-color': ['match', ['get', 'class'], ['residential', 'commercial', 'industrial'], '#ebe6dc', none] as never },
  },
  { id: 'topo-water', type: 'fill', source: 'omt', 'source-layer': 'water', layout: { visibility: 'none' }, paint: { 'fill-color': '#9cc9e6', 'fill-outline-color': '#4a8fc7' } },
  {
    id: 'topo-waterway', type: 'line', source: 'omt', 'source-layer': 'waterway', minzoom: 9, layout: { visibility: 'none' },
    paint: { 'line-color': '#4a8fc7', 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.5, 14, 1.6] as never },
  },
  {
    id: 'topo-path', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 12, layout: { visibility: 'none' },
    filter: ['match', ['get', 'class'], ['path', 'track'], true, false] as never,
    paint: { 'line-color': '#1a1a1a', 'line-width': 0.9, 'line-dasharray': [3, 2] },
  },
  {
    id: 'topo-minor', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 12, layout: { visibility: 'none', 'line-cap': 'round' },
    filter: ['match', ['get', 'class'], ['minor', 'service'], true, false] as never,
    paint: { 'line-color': '#1a1a1a', 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 0.6, 15, 1.4] as never },
  },
  {
    id: 'topo-road-casing', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 8, layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
    filter: ['match', ['get', 'class'], TOPO_ROAD_MAJOR, true, false] as never,
    paint: { 'line-color': '#1a1a1a', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 1.4, 14, 5] as never },
  },
  {
    id: 'topo-road', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 8, layout: { visibility: 'none', 'line-cap': 'round', 'line-join': 'round' },
    filter: ['match', ['get', 'class'], TOPO_ROAD_MAJOR, true, false] as never,
    paint: {
      'line-color': ['match', ['get', 'class'], ['motorway', 'trunk'], '#d4473b', 'primary', '#e8913a', '#f2cc4a'] as never,
      'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.7, 14, 3.4] as never,
    },
  },
  {
    id: 'topo-rail', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 8, layout: { visibility: 'none' },
    filter: ['==', ['get', 'class'], 'rail'],
    paint: { 'line-color': '#1a1a1a', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 1.2, 14, 3] as never },
  },
  {
    id: 'topo-rail-dash', type: 'line', source: 'omt', 'source-layer': 'transportation', minzoom: 8, layout: { visibility: 'none' },
    filter: ['==', ['get', 'class'], 'rail'],
    paint: { 'line-color': '#ffffff', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.6, 14, 1.6] as never, 'line-dasharray': [3, 3] },
  },
  { id: 'topo-building', type: 'fill', source: 'omt', 'source-layer': 'building', minzoom: 13, layout: { visibility: 'none' }, paint: { 'fill-color': '#3a3a3a', 'fill-opacity': 0.85 } },
  {
    id: 'topo-boundary', type: 'line', source: 'omt', 'source-layer': 'boundary', layout: { visibility: 'none' },
    filter: ['all', ['<=', ['get', 'admin_level'], 4], ['!=', ['get', 'maritime'], 1]] as never,
    paint: { 'line-color': '#5a5a5a', 'line-width': 1.1, 'line-dasharray': [4, 2, 1, 2] },
  },
];
/** 지형도 바탕을 이루는 레이어 (켜고 끄기용) */
export const TOPO_LAYER_IDS = TOPO_STYLE_LAYERS.map(l => l.id);

/** 지명 색: 지형도에서는 흑색 글자 + 흰 테두리 (종이 지도처럼), 그 밖의 바탕은 원래 색 */
export function labelPaint(id: string, topo: boolean): { color: DataDrivenPropertyValueSpecification<string>; halo: string } {
  const layer = LABEL_LAYERS.find(l => l.id === id) as { paint?: Record<string, unknown> } | undefined;
  if (!topo) return { color: layer?.paint?.['text-color'] as DataDrivenPropertyValueSpecification<string>, halo: HALO['text-halo-color'] };
  return { color: id === 'label-water' ? '#2f6fa8' : id === 'label-peak' ? '#6b3e1f' : '#141414', halo: 'rgba(255, 255, 255, 0.9)' };
}
export const LABEL_LAYER_IDS = LABEL_LAYERS.map(l => l.id);
