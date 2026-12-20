import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { clock, trailTicks, type TrailPt } from '../core/trail';
import { AttributionControl, Map as MLMap, Marker, setWorkerUrl, type GeoJSONSource } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
// MapLibre v6 는 워커를 별도 모듈로 불러온다. 번들 후에도 찾을 수 있게 파일로 내보내 주소를 알려 준다.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { staleness } from '../core/tactical';
import { bearingDeg, circle, destination, distanceNm, pad3, type Fix } from '../geo';
import { contactMotion, statusOf, type Ao, type Cctv, type Position, type SharedObject, type Target, type UavSortie } from '../types';
import { areaKind, LINE_KINDS, lineKind, markerSvg, staleSvg, unitSvg } from './marks';
import { contourSource } from './contours';
import { mgrsGrid } from './mgrsGrid';
import { MAP_FONT } from './fonts';
import { api } from '../core/api';
import { buildingVisibility } from './buildings';
import { buildStyle, CONTOUR_LAYERS, GRID_LAYERS, gridPaint, LABEL_LAYER_IDS, labelPaint, LAYERS_3D, OSM_LAYER_IDS, TOPO_LAYER_IDS } from './style';
import { circlePolygon, fmtArea, fmtLength, isCircle, lineLength, metersBetween, midpointAlong, polygonArea, ringCenter } from './measure';
import { iconKey, isLob, TARGET_ICON_PX } from './ntds';
import { ensureImages, labelKey, RING_KEY, textKey, type ExtraImage } from './symbols';
import { compassRoseSvg } from './compassRose';
import { useCompass } from '../screens/Hud';
import type { FireOverlay } from '../features/fireSupport';
import type { FieldOverlay } from '../features/fieldTools';

setWorkerUrl(workerUrl);

export interface MapHandle {
  flyTo(lon: number, lat: number, zoom?: number): void;
  easeTo(lon: number, lat: number): void;
  jumpTo(lon: number, lat: number, zoom: number): void;
  /** 점들이 모두 보이게 맞춘다 [lon, lat][] */
  fitPoints(pts: [number, number][]): void;
  resetNorth(): void;
  zoomBy(delta: number): void;
  /** 지도 좌표 → 화면 좌표 (원형 메뉴 위치) */
  project(lon: number, lat: number): { x: number; y: number } | null;
  center(): LngLat | null;
  /** 지금 화면에 보이는 범위 [서, 남, 동, 북] (오프라인 지도 받기) */
  bounds(): [number, number, number, number] | null;
  /** 이 위치에 원이 퍼지는 효과를 잠깐 띄운다 (목록에서 고른 표적이 어디인지 보이게) */
  ping(lon: number, lat: number): void;
}

const PING_MS = 6000; // styles.css .map-ping 애니메이션(1.8s × 3회)이 끝난 뒤 지운다

export interface MapViewState { zoom: number; bearing: number; lat: number }
export type BaseLayer = 'vector' | 'osm' | 'sat' | 'topo';
export type LngLat = [number, number];
export type ScreenPt = { x: number; y: number };

interface Props {
  token: string;
  targets: Target[];
  me: Fix | null;
  /** 내 위치 방위 원(나침반) 표시. 바늘은 기기 나침반 → 이동 중 GPS 진행 방위 순으로 가리킨다 */
  compass: boolean;
  ao: Ao | null;
  selectedId: string | null;
  base: BaseLayer;
  /** MGRS 격자선 (모든 바탕) */
  grid: boolean;
  /** 등고선 (지형도 바탕에서는 늘 보임, 다른 바탕에서는 이 값으로) */
  contours: boolean;
  /** 공공 도로 CCTV 위치 (인터넷 필요, 확대 단계 CCTV_MIN_ZOOM 부터) */
  cctv: boolean;
  /** 3D: 기울여 보기 + 지형 고저·음영 + 건물 입체 */
  view3d: boolean;
  /** 게이트웨이에 국가 건물 자료가 있음 (로그인 응답 buildings) — 3D 에서 OSM 건물 대신 쓴다 */
  buildings: boolean;
  /** 지도 위를 덮는 패널(다이얼·상황 요약) 만큼 비워 두고 가운데를 맞춘다 */
  padding: { left: number; right: number; top: number; bottom: number };
  measuring: boolean;
  measure: LngLat[];
  /** 유도선 (내 위치 → 대상) */
  guideLine?: [LngLat, LngLat] | null;
  /** 도로 경로 (도보·차량 안내): 경로선, 출발·도착 직선 구간(점선), 회전 지점 */
  route?: { mode: 'walk' | 'drive'; coords: LngLat[]; start: LngLat; end: LngLat; turns: LngLat[] } | null;
  /** 이동궤적(지나온 길): 시간순 점. 선과 시각 눈금으로 그린다 */
  trail?: TrailPt[] | null;
  /** 팀원 위치 (나 제외) */
  positions: Position[];
  /** 지도에 그리는 공유 객체 (교신 제외) */
  objects: SharedObject[];
  /** 화력·유도 도구 오버레이 (탄착·수정사격·유도 경로·LOS·통제구역) */
  fireOverlay?: FireOverlay | null;
  /** 야전 도구 오버레이 (HLZ 경사도 원·Bloodhound 추적선·Geofence 경계) */
  fieldOverlay?: FieldOverlay | null;
  /** 정찰 중인 드론 (시뮬레이션): 계획 경로 · 지나온 궤적 · 센서 범위 · 기체 */
  uavs?: UavSortie[];
  /** 그리는 중인 선·구역 */
  draft?: { kind: 'line' | 'area' | 'circle'; pts: LngLat[] } | null;
  /** 지도를 누르면 위치만 받는 상태 (마커 놓기·선 그리기) */
  picking: boolean;
  now: number;
  symbolsVersion: number;
  onPick(pt: LngLat): void;
  onSelect(id: string | null, at?: ScreenPt): void;
  onPositionTap(userId: string, at: ScreenPt): void;
  onMeTap(at: ScreenPt): void;
  onObjectTap(id: string, at?: ScreenPt): void;
  onCctvTap(cam: Cctv): void;
  onLongPress(at: ScreenPt, pt: LngLat, armed: boolean): void;
  /** 사용자가 지도를 끌었다 (추적 고정 해제용) */
  onUserMove(): void;
  onView(v: MapViewState): void;
  onMeasurePoint(p: LngLat): void;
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
const TAP_PX = 18;            // 장갑·흔들림을 고려한 누름 범위
const LONG_PRESS_MS = 520;
const LONG_PRESS_SLOP = 10;
const SCALE = 2;
const CCTV_MIN_ZOOM = 9; // 이보다 넓게 보면 수천 대가 겹쳐 그리지 않는다

type FC = GeoJSON.FeatureCollection;
const fc = (features: GeoJSON.Feature[]): FC => ({ type: 'FeatureCollection', features });
const pt = (c: [number, number], properties: Record<string, unknown>): GeoJSON.Feature =>
  ({ type: 'Feature', geometry: { type: 'Point', coordinates: c }, properties });

function targetData(targets: Target[]): FC {
  return fc(targets.map(t => pt([t.longitude, t.latitude],
    { id: t.id, icon: iconKey(t), label: labelKey(t), rank: PRIORITY[t.status || ''] ?? 1, prio: labelPrio(t) })));
}

/** 이동 중인 접촉 보고도 ATHENA 표적처럼 속향벡터를 그리도록 같은 모양으로 바꾼다 */
function movingContacts(objects: SharedObject[]): Target[] {
  const out: Target[] = [];
  for (const o of objects) {
    const mv = o.kind === 'contact' && o.data.geom?.type === 'Point' ? contactMotion(o.data) : null;
    if (!mv) continue;
    const [lon, lat] = o.data.geom!.coordinates as [number, number];
    out.push({ id: o.id, latitude: lat, longitude: lon, speed: mv.kn, heading: mv.heading, status: String(o.data.affiliation || 'unidentified') });
  }
  return out;
}

/** 재관측 이력: 이전 관측 지점들 → 지금 위치를 점선으로 잇고, 이전 지점마다 관측 시각(HHMM) 라벨 */
function trackData(objects: SharedObject[]): { fc: FC; images: ExtraImage[] } {
  const out: GeoJSON.Feature[] = [];
  const images: ExtraImage[] = [];
  for (const o of objects) {
    const track = o.kind === 'contact' && o.data.geom?.type === 'Point' ? o.data.track : undefined;
    if (!track?.length) continue;
    const color = statusOf({ status: String(o.data.affiliation || 'unidentified') } as Target).color;
    const cur = o.data.geom!.coordinates as [number, number];
    out.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [...track.map(p => [p.lon, p.lat]), cur] }, properties: { color } });
    for (const p of track) {
      const d = new Date(p.at);
      const text = Number.isNaN(d.getTime()) ? '' : `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
      if (text) images.push({ key: textKey(text), text });
      out.push(pt([p.lon, p.lat], { color, label: text ? textKey(text) : '' }));
    }
  }
  return { fc: fc(out), images };
}

/** 예상 이동 지점(분): 지금 속력·침로를 그대로 유지한다고 가정한 추측항법 위치 */
const PREDICT_MIN = [10, 30, 60];
const PREDICT_IMAGES: ExtraImage[] = PREDICT_MIN.map(m => ({ key: textKey(`+${m}분`), text: `+${m}분` }));

function predictData(list: Target[]): FC {
  const out: GeoJSON.Feature[] = [];
  for (const t of list) {
    const kn = Number(t.speed) || 0;
    if (kn < 0.5 || t.heading == null || isLob(t.type)) continue;
    const color = statusOf(t).color;
    const pts = PREDICT_MIN.map(m => destination(t.latitude, t.longitude, Number(t.heading), (kn * m) / 60));
    out.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [[t.longitude, t.latitude], ...pts] }, properties: { color } });
    pts.forEach((c, i) => out.push(pt(c, { color, label: textKey(`+${PREDICT_MIN[i]}분`) })));
  }
  return fc(out);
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

/** 공유 객체 → 지도 데이터 + 필요한 그림 */
function objectData(objects: SharedObject[]) {
  const pts: GeoJSON.Feature[] = [], lines: GeoJSON.Feature[] = [], areas: GeoJSON.Feature[] = [], sos: GeoJSON.Feature[] = [];
  const images: ExtraImage[] = [];
  const need = new Set<string>();
  const img = (x: ExtraImage) => { if (!need.has(x.key)) { need.add(x.key); images.push(x); } };
  const label = (text?: string) => {
    if (!text) return '';
    const key = textKey(text.slice(0, 24));
    img({ key, text: text.slice(0, 24) });
    return key;
  };
  // 측정 라벨 (선 길이 · 구역 면적): 이름 라벨과 다른 층으로, 이름과 겹치지 않는 자리에
  const measure = (text: string) => {
    const key = textKey(text.slice(0, 36));
    img({ key, text: text.slice(0, 36) });
    return key;
  };
  for (const o of objects) {
    const g = o.data.geom;
    if (!g) continue;
    const pending = !!o.pending;
    // 지도 표시 불투명도 (작성자가 정한 값, 기본 1) — 전송 대기 중이면 조금 더 흐리게
    const op = Math.min(1, Math.max(0.1, Number(o.data.opacity) || 1));
    if (g.type === 'Point') {
      let icon = '';
      // 마커·접촉 보고는 ATHENA 표적처럼 TN 을 라벨로 (TN 은 서버가 매기므로 전송 대기 중에는 이름으로)
      const tn = o.kind === 'contact' || o.kind === 'marker' ? (o.data.tn as string | undefined) : undefined;
      let text = tn || o.data.label;
      if (o.kind === 'contact') {
        const sym = String(o.data.symbol || 'land'), st = String(o.data.affiliation || 'enemy'), ech = String(o.data.echelon || '');
        icon = `c|${sym}|${st}|${ech}`;
        img({ key: icon, svg: () => unitSvg(sym, st, TARGET_ICON_PX * SCALE, ech || undefined) });
        text = text || (o.data.count ? `×${o.data.count}` : '');
      } else if (o.kind === 'sos') {
        // 비상은 붉은 고리로만 그린다 (발신자 위치 부호·라벨과 겹치지 않게). 상세는 경보 띠에서 연다.
        if (!['cancelled', 'done'].includes(String(o.data.status))) sos.push(pt(g.coordinates, { id: o.id }));
        continue;
      } else if (o.kind === 'request') {
        const k = o.data.type === 'medevac' ? 'cas' : 'obj';
        icon = `m|${k}|${pending ? 1 : 0}`;
        img({ key: icon, svg: () => markerSvg(k, 24 * SCALE, pending) });
        text = text || (o.data.type === 'medevac' ? 'MEDEVAC' : '지원 요청');
      } else {
        const k = String(o.data.icon || 'poi');
        icon = `m|${k}|${pending ? 1 : 0}`;
        img({ key: icon, svg: () => markerSvg(k, 24 * SCALE, pending) });
      }
      pts.push(pt(g.coordinates, { id: o.id, icon, label: label(text), pending, op }));
    } else if (g.type === 'LineString') {
      const k = lineKind(String(o.data.icon || ''));
      lines.push({ type: 'Feature', geometry: g, properties: { id: o.id, kind: k.id, color: String(o.data.color || k.color), pending, op } });
      if (o.data.label) pts.push(pt(g.coordinates[0], { id: o.id, icon: '', label: label(o.data.label), pending }));
      if (g.coordinates.length >= 2) {
        pts.push(pt(midpointAlong(g.coordinates as [number, number][]), { id: o.id, icon: '', label: measure(fmtLength(lineLength(g.coordinates as [number, number][]))), pending, measure: true, anc: 'top' }));
      }
    } else if (g.type === 'Polygon') {
      const k = areaKind(String(o.data.icon || ''));
      // 사격금지(NFA) · 화력제한(RFA) 구역은 늘 빨강/주황으로 구분해 보여 준다
      const fsColor = o.data.fsZone === 'nfa' ? '#ff4040' : o.data.fsZone === 'rfa' ? '#ffb020' : '';
      areas.push({ type: 'Feature', geometry: g, properties: { id: o.id, color: fsColor || String(o.data.color || k.color), pending, op } });
      const ring = g.coordinates[0];
      const n = Math.max(1, ring.length - 1);
      const c: [number, number] = [ring.slice(0, n).reduce((s, p) => s + p[0], 0) / n, ring.slice(0, n).reduce((s, p) => s + p[1], 0) / n];
      if (o.data.label) pts.push(pt(c, { id: o.id, icon: '', label: label(o.data.label), pending }));
      // 면적 (원형 구역은 반경도): 가운데 위쪽에 — 이름 라벨은 가운데 아래쪽
      const circ = isCircle(o.data.circle) ? o.data.circle : null;
      const area = fmtArea(circ ? Math.PI * circ.r * circ.r : polygonArea(ring as [number, number][]));
      pts.push(pt(circ ? circ.c : c, { id: o.id, icon: '', label: measure(area), pending, measure: true, anc: 'bottom' }));
      if (circ) pts.push(pt(circ.c, { id: o.id, icon: '', label: measure(`반경 ${fmtLength(circ.r)}`), pending, measure: true, anc: 'top' }));
    }
  }
  return { pts: fc(pts), lines: fc(lines), areas: fc(areas), sos, images };
}

const UAV_COLOR = '#7dd3fc';
const UAV_ICON = 'uav|craft';
/** 위에서 본 쿼드콥터 (위쪽이 진행 방향). icon-rotate 로 방위만큼 돌린다 */
const uavSvg = () => `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">
<g stroke="#04070b" stroke-width="3" fill="none"><path d="M18 18L46 46M46 18L18 46"/></g>
<g stroke="${UAV_COLOR}" stroke-width="5" fill="none" stroke-linecap="round"><path d="M18 18L46 46M46 18L18 46"/></g>
<g fill="none" stroke="${UAV_COLOR}" stroke-width="3">${[[16, 16], [48, 16], [16, 48], [48, 48]].map(([x, y]) => `<circle cx="${x}" cy="${y}" r="9"/>`).join('')}</g>
<path d="M32 10L41 30H23Z" fill="${UAV_COLOR}" stroke="#04070b" stroke-width="2"/>
<circle cx="32" cy="32" r="6" fill="#04070b" stroke="${UAV_COLOR}" stroke-width="3"/></svg>`;

/** 드론 → 지도 데이터 (경로·궤적 선, 센서 원, 기체 점) */
function uavData(uavs: UavSortie[]) {
  const lines: GeoJSON.Feature[] = [];
  const crafts: GeoJSON.Feature[] = [];
  const images: ExtraImage[] = [{ key: UAV_ICON, svg: uavSvg }];
  for (const u of uavs) {
    const flying = u.state === 'flying';
    if (u.route.length >= 2) lines.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: u.route }, properties: { part: 'route' } });
    if (u.trail.length >= 2) lines.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: u.trail }, properties: { part: 'trail' } });
    if (flying) lines.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [circle(u.pos[1], u.pos[0], u.sensor_m / 1852, 48)] }, properties: { part: 'sensor' } });
    const text = `${u.callsign}${flying ? '' : ' · 임무 종료'}`;
    images.push({ key: textKey(text), text });
    crafts.push(pt(u.pos, { id: u.id, icon: UAV_ICON, label: textKey(text), heading: u.heading, op: flying ? 1 : 0.5 }));
  }
  return { lines: fc(lines), crafts: fc(crafts), images };
}

/** 팀원 위치 → 지도 데이터. 보고가 늦어질수록 흐려지고, 두절되면 회색이 된다. */
function teamData(positions: Position[], now: number) {
  const images: ExtraImage[] = [];
  const need = new Set<string>();
  const feats: GeoJSON.Feature[] = [];
  const sos: GeoJSON.Feature[] = [];
  for (const p of positions) {
    const st = staleness(p.t, now);
    const sym = p.symbol || 'per';
    const icon = `p|${sym}|${st === 'lost' ? 'lost' : 'ok'}`;
    if (!need.has(icon)) {
      need.add(icon);
      images.push({ key: icon, svg: () => (st === 'lost' ? staleSvg(sym, TARGET_ICON_PX * SCALE) : unitSvg(sym, 'friendly', TARGET_ICON_PX * SCALE)) });
    }
    const text = p.callsign || p.display_name;
    const lk = textKey(text);
    if (!need.has(lk)) { need.add(lk); images.push({ key: lk, text }); }
    feats.push(pt([p.lon, p.lat], { id: p.user_id, icon, label: lk, fade: st === 'live' ? 1 : st === 'late' ? 0.65 : 0.45 }));
    if (p.state === 'sos') sos.push(pt([p.lon, p.lat], { id: p.user_id }));
  }
  return { fc: fc(feats), sos, images };
}

/** 썸네일을 표적 부호 위로 띄우는 높이(px): 부호 반쪽 + 꼬리 + 여유. 부호를 가리지 않아 표적을 그대로 누를 수 있다. */
// 사진 썸네일: 꼬리(8px) 끝이 표적 아이콘(27px) 윗변에 닿게 — 표적 바로 위
const PIN_LIFT = 23;
/** 지도 화면이 이보다 넓으면(긴 쪽 기준 km) 사진 썸네일을 숨긴다 — 축소하면 썸네일이 지도를 가리지 않게 */
const MEDIA_MAX_SPAN_KM = 40;
/** 지도 마커 틀. maplibre 가 이 요소를 position:absolute 로 옮기므로, 모양을 가진 단추는 안쪽에 넣는다. */
function wrapPin(pin: HTMLElement): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'media-pin-wrap';
  wrap.appendChild(pin);
  return wrap;
}

/** 선 끝 화살표 그림 (위쪽을 가리키는 삼각형). 색마다 한 번만 만든다. */
function arrowImage(map: MLMap, color: string): string {
  const id = `line-arrow-${color}`;
  if (map.hasImage(id)) return id;
  const size = 44;
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const ctx = cv.getContext('2d')!;
  ctx.beginPath();
  ctx.moveTo(size / 2, 3);
  ctx.lineTo(size - 7, size - 8);
  ctx.lineTo(size / 2, size - 16);
  ctx.lineTo(7, size - 8);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineJoin = 'round';
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(8, 9, 10, 0.85)';
  ctx.stroke();
  map.addImage(id, ctx.getImageData(0, 0, size, size), { pixelRatio: 2 });
  return id;
}

/** 선마다 마지막 구간의 방향을 가리키는 화살표 점 하나. */
function arrowHeads(map: MLMap, lines: GeoJSON.Feature[]): GeoJSON.Feature[] {
  const out: GeoJSON.Feature[] = [];
  for (const f of lines) {
    if (f.geometry.type !== 'LineString') continue;
    const c = f.geometry.coordinates;
    const end = c[c.length - 1];
    let i = c.length - 2;
    while (i >= 0 && c[i][0] === end[0] && c[i][1] === end[1]) i--;
    if (i < 0) continue;
    const color = String(f.properties?.color || '#e6ebf2');
    out.push(pt([end[0], end[1]], {
      id: f.properties?.id ?? '', icon: arrowImage(map, color), pending: !!f.properties?.pending,
      bearing: bearingDeg(c[i][1], c[i][0], end[1], end[0]),
    }));
  }
  return out;
}

const MapView = forwardRef<MapHandle, Props>(function MapView(props, ref) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MLMap | null>(null);
  const meMarker = useRef<Marker | null>(null);
  const roseMarker = useRef<Marker | null>(null);
  const trailMarkers = useRef<Marker[]>([]);
  const measureMarker = useRef<Marker | null>(null);
  const mediaMarkers = useRef(new Map<string, { marker: Marker; objId: string; count: number }>());
  const [ready, setReady] = useState(false);
  const latest = useRef(props);
  latest.current = props;
  const devHeading = useCompass(props.compass);
  const gpsHeading = props.me?.speed && props.me.speed > 0.5 && props.me.heading != null ? props.me.heading : null;
  const compassHeading = devHeading ?? gpsHeading;

  useImperativeHandle(ref, () => ({
    flyTo: (lon, lat, zoom) => mapRef.current?.flyTo({ center: [lon, lat], zoom: zoom ?? Math.max(mapRef.current.getZoom(), 10), speed: 1.6 }),
    easeTo: (lon, lat) => mapRef.current?.easeTo({ center: [lon, lat], duration: 600 }),
    jumpTo: (lon, lat, zoom) => mapRef.current?.jumpTo({ center: [lon, lat], zoom }),
    fitPoints: pts => {
      if (!pts.length || !mapRef.current) return;
      const lons = pts.map(p => p[0]);
      const lats = pts.map(p => p[1]);
      mapRef.current.fitBounds([[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]],
        { padding: 24, maxZoom: 15, duration: 0 });
    },
    resetNorth: () => mapRef.current?.resetNorth({ duration: 400 }),
    zoomBy: delta => mapRef.current?.zoomTo(mapRef.current.getZoom() + delta, { duration: 250 }),
    ping: (lon, lat) => {
      const map = mapRef.current;
      if (!map) return;
      const el = document.createElement('div');
      el.className = 'map-ping';
      el.innerHTML = '<i></i><i></i><i></i>';
      const marker = new Marker({ element: el }).setLngLat([lon, lat]).addTo(map);
      window.setTimeout(() => marker.remove(), PING_MS);
    },
    project: (lon, lat) => {
      const m = mapRef.current;
      if (!m) return null;
      const p = m.project([lon, lat]);
      const r = m.getContainer().getBoundingClientRect();
      return { x: p.x + r.left, y: p.y + r.top };
    },
    bounds: () => {
      const b = mapRef.current?.getBounds();
      return b ? [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()] : null;
    },
    center: () => {
      const c = mapRef.current?.getCenter();
      return c ? [c.lng, c.lat] : null;
    },
  }), []);

  useEffect(() => {
    const ao = latest.current.ao;
    const contours = contourSource(location.origin, () => latest.current.token);
    contours.setup();
    const map = new MLMap({
      container: container.current!,
      style: buildStyle(location.origin, contours.tilesUrl),
      center: ao ? [ao.lon, ao.lat] : [125.95, 37.45],
      zoom: ao ? 11 : 10.5,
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

    // 사진 썸네일 보이기: 화면이 MEDIA_MAX_SPAN_KM 이내로 확대됐을 때만
    const mediaVisibility = () => {
      const b = map.getBounds(), c = map.getCenter();
      const widthKm = distanceNm(c.lat, b.getWest(), c.lat, b.getEast()) * 1.852;
      const heightKm = distanceNm(b.getSouth(), c.lng, b.getNorth(), c.lng) * 1.852;
      map.getContainer().classList.toggle('media-far', Math.max(widthKm, heightKm) > MEDIA_MAX_SPAN_KM);
    };
    map.on('moveend', mediaVisibility);
    map.on('zoomend', mediaVisibility);
    map.on('resize', mediaVisibility);
    map.on('load', () => {
      mediaVisibility();
      const empty = fc([]);
      for (const id of ['ao', 'accuracy', 'leaders', 'targets', 'selected', 'measure', 'guide', 'route', 'trail', 'obj-area', 'obj-line', 'obj-arrow', 'draft-arrow', 'obj-pt', 'team', 'sos', 'draft', 'draft-label', 'fire', 'field', 'predict', 'hist', 'uav-lines', 'uav', 'cctv']) {
        map.addSource(id, { type: 'geojson', data: empty });
      }
      map.addLayer({ id: 'ao', type: 'line', source: 'ao', paint: { 'line-color': '#22e3ff', 'line-opacity': 0.45, 'line-width': 1.2, 'line-dasharray': [4, 3] } });
      // 공유 구역·선 (표적 아래)
      map.addLayer({ id: 'obj-area-fill', type: 'fill', source: 'obj-area',
        paint: { 'fill-color': ['get', 'color'], 'fill-opacity': ['*', ['coalesce', ['get', 'op'], 1], ['case', ['get', 'pending'], 0.06, 0.13]] } });
      map.addLayer({ id: 'obj-area-line', type: 'line', source: 'obj-area',
        paint: { 'line-color': ['get', 'color'], 'line-width': 2, 'line-opacity': ['*', ['coalesce', ['get', 'op'], 1], 0.9], 'line-dasharray': [5, 2] } });
      for (const k of LINE_KINDS) {
        map.addLayer({ id: `obj-line-${k.id}`, type: 'line', source: 'obj-line', filter: ['==', ['get', 'kind'], k.id],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': ['get', 'color'], 'line-width': 2.6, 'line-opacity': ['*', ['coalesce', ['get', 'op'], 1], ['case', ['get', 'pending'], 0.55, 0.95]],
            ...(k.dash.length ? { 'line-dasharray': k.dash } : {}) } });
      }
      map.addLayer({ id: 'accuracy', type: 'fill', source: 'accuracy', paint: { 'fill-color': '#2b8cff', 'fill-opacity': 0.12, 'fill-outline-color': '#2b8cff' } });
      map.addLayer({ id: 'trail-casing', type: 'line', source: 'trail', filter: ['==', ['geometry-type'], 'LineString'],
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#0b0c0d', 'line-width': 6, 'line-opacity': 0.55 } });
      map.addLayer({ id: 'trail-line', type: 'line', source: 'trail', filter: ['==', ['geometry-type'], 'LineString'],
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#cde852', 'line-width': 3, 'line-opacity': 0.95 } });
      map.addLayer({ id: 'trail-pt', type: 'circle', source: 'trail', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': 4, 'circle-color': '#0b0c0d', 'circle-stroke-color': '#cde852', 'circle-stroke-width': 2 } });
      // 도로 경로: 검은 테두리 + 방식별 색(도보 녹색 · 차량 청색), 도로 밖 직선 구간은 점선, 회전 지점은 흰 점
      const routeColor = ['match', ['get', 'mode'], 'walk', '#34d399', '#60a5fa'];
      map.addLayer({ id: 'route-casing', type: 'line', source: 'route', filter: ['==', ['get', 'part'], 'road'],
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#06121f', 'line-width': 9, 'line-opacity': 0.75 } });
      map.addLayer({ id: 'route-line', type: 'line', source: 'route', filter: ['==', ['get', 'part'], 'road'],
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': routeColor as never, 'line-width': 5 } });
      map.addLayer({ id: 'route-link', type: 'line', source: 'route', filter: ['==', ['get', 'part'], 'link'],
        paint: { 'line-color': routeColor as never, 'line-width': 2.5, 'line-dasharray': [1.5, 1.5] } });
      map.addLayer({ id: 'route-turn', type: 'circle', source: 'route', minzoom: 12, filter: ['==', ['get', 'part'], 'turn'],
        paint: { 'circle-radius': 4, 'circle-color': '#ffffff', 'circle-stroke-color': '#06121f', 'circle-stroke-width': 2 } });
      map.addLayer({ id: 'guide-line', type: 'line', source: 'guide',
        paint: { 'line-color': '#38bdf8', 'line-width': 2.5, 'line-dasharray': [3, 2] } });
      // ATHENA: 속향벡터 굵기 1·불투명도 0.75, 700km 이내에서만 · 방위선은 점선 0.85, 항상
      map.addLayer({ id: 'vectors', type: 'line', source: 'leaders', minzoom: 6, filter: ['!', ['get', 'lob']],
        paint: { 'line-color': ['get', 'color'], 'line-width': 1, 'line-opacity': 0.75 } });
      map.addLayer({ id: 'bearings', type: 'line', source: 'leaders', filter: ['get', 'lob'],
        paint: { 'line-color': ['get', 'color'], 'line-width': 1, 'line-opacity': 0.85, 'line-dasharray': [4, 3] } });
      // 재관측 이력(지나온 경로): 촘촘한 점선 + 속 빈 작은 점 + 관측 시각
      map.addLayer({ id: 'hist-line', type: 'line', source: 'hist', filter: ['==', ['geometry-type'], 'LineString'],
        paint: { 'line-color': ['get', 'color'], 'line-width': 1.5, 'line-opacity': 0.7, 'line-dasharray': [1, 2] } });
      map.addLayer({ id: 'hist-pts', type: 'circle', source: 'hist', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': 3.5, 'circle-color': ['get', 'color'], 'circle-opacity': 0.35, 'circle-stroke-width': 1.5, 'circle-stroke-color': ['get', 'color'] } });
      map.addLayer({ id: 'hist-labels', type: 'symbol', source: 'hist', filter: ['all', ['==', ['geometry-type'], 'Point'], ['!=', ['get', 'label'], '']], layout: {
        'icon-image': ['get', 'label'], 'icon-anchor': 'top', 'icon-offset': [0, 6], 'icon-allow-overlap': false,
      } });
      // 예상 이동 지점: 표적에서 점선으로 잇고, 시간 지점마다 점 + '+10분' 라벨
      map.addLayer({ id: 'predict-line', type: 'line', source: 'predict', filter: ['==', ['geometry-type'], 'LineString'],
        paint: { 'line-color': ['get', 'color'], 'line-width': 1.2, 'line-opacity': 0.55, 'line-dasharray': [2, 3] } });
      map.addLayer({ id: 'predict-pts', type: 'circle', source: 'predict', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': 4, 'circle-color': '#0b0f14', 'circle-stroke-width': 2, 'circle-stroke-color': ['get', 'color'] } });
      map.addLayer({ id: 'predict-labels', type: 'symbol', source: 'predict', filter: ['==', ['geometry-type'], 'Point'], layout: {
        'icon-image': ['get', 'label'], 'icon-anchor': 'left', 'icon-offset': [7, 0], 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      } });
      // 비상: 붉은 고리 (공유 SOS 와 SOS 상태 팀원)
      map.addLayer({ id: 'sos-halo', type: 'circle', source: 'sos',
        paint: { 'circle-radius': 26, 'circle-color': '#ff2d2d', 'circle-opacity': 0.18, 'circle-stroke-width': 2.5, 'circle-stroke-color': '#ff4d4d' } });
      map.addLayer({ id: 'selected', type: 'symbol', source: 'selected', layout: {
        'icon-image': RING_KEY, 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      } });
      // 라벨은 심볼 아래(ATHENA 기본 자리), 겹치면 우선순위가 낮은 것부터 숨긴다
      map.addLayer({ id: 'labels', type: 'symbol', source: 'targets', layout: {
        'icon-image': ['get', 'label'], 'icon-anchor': 'top', 'icon-offset': [0, 16.5],
        'icon-allow-overlap': false, 'symbol-sort-key': ['get', 'prio'], 'icon-padding': 1,
      } });
      map.addLayer({ id: 'targets', type: 'symbol', source: 'targets', layout: {
        'icon-image': ['get', 'icon'], 'icon-size': ICON_SIZE, 'icon-allow-overlap': true, 'icon-ignore-placement': false,
        'icon-anchor': 'center', 'symbol-sort-key': ['get', 'rank'], 'icon-padding': 0,
      } });
      // 선 끝 화살표: 그린 방향(이동 방향)을 알린다
      for (const id of ['obj-arrow', 'draft-arrow']) {
        map.addLayer({ id, type: 'symbol', source: id, layout: {
          'icon-image': ['get', 'icon'], 'icon-anchor': 'top', 'icon-rotate': ['get', 'bearing'], 'icon-rotation-alignment': 'map',
          'icon-allow-overlap': true, 'icon-ignore-placement': true,
        }, paint: { 'icon-opacity': ['case', ['get', 'pending'], 0.55, 1] } });
      }
      // 공유 지점 (마커·접촉·요청·비상)
      map.addLayer({ id: 'obj-labels', type: 'symbol', source: 'obj-pt', filter: ['all', ['!=', ['get', 'label'], ''], ['!', ['has', 'measure']]], layout: {
        'icon-image': ['get', 'label'], 'icon-anchor': 'top', 'icon-offset': [0, 16.5], 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      } });
      // 선 길이 · 구역 면적 (선은 가운데 지점 아래, 구역은 가운데 위 · 원형은 반경을 아래에)
      map.addLayer({ id: 'obj-measure', type: 'symbol', source: 'obj-pt', filter: ['has', 'measure'], minzoom: 8, layout: {
        'icon-image': ['get', 'label'], 'icon-anchor': ['get', 'anc'] as never, 'icon-offset': [0, 4], 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      }, paint: { 'icon-opacity': ['case', ['get', 'pending'], 0.6, 0.95] } });
      map.addLayer({ id: 'obj-icons', type: 'symbol', source: 'obj-pt', filter: ['!=', ['get', 'icon'], ''], layout: {
        'icon-image': ['get', 'icon'], 'icon-size': ICON_SIZE, 'icon-allow-overlap': true,
      }, paint: { 'icon-opacity': ['*', ['coalesce', ['get', 'op'], 1], ['case', ['get', 'pending'], 0.6, 1]] } });
      // 공공 CCTV (켰을 때만 자료가 들어온다)
      map.addLayer({ id: 'cctv', type: 'circle', source: 'cctv', paint: {
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 3.5, 14, 6], 'circle-color': '#b48cff',
        'circle-stroke-color': '#04070b', 'circle-stroke-width': 1.5 } });
      map.addLayer({ id: 'cctv-labels', type: 'symbol', source: 'cctv', minzoom: 13, layout: {
        'text-field': ['get', 'name'], 'text-font': [MAP_FONT], 'text-size': 10.5, 'text-anchor': 'top', 'text-offset': [0, 0.8],
        'text-optional': true }, paint: { 'text-color': '#d9c8ff', 'text-halo-color': '#04070b', 'text-halo-width': 1.4 } });
      // 팀원
      map.addLayer({ id: 'team-labels', type: 'symbol', source: 'team', layout: {
        'icon-image': ['get', 'label'], 'icon-anchor': 'top', 'icon-offset': [0, 16.5], 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      }, paint: { 'icon-opacity': ['get', 'fade'] } });
      map.addLayer({ id: 'team', type: 'symbol', source: 'team', layout: {
        'icon-image': ['get', 'icon'], 'icon-size': ICON_SIZE, 'icon-allow-overlap': true,
      }, paint: { 'icon-opacity': ['get', 'fade'] } });
      // 드론 정찰: 센서 범위 · 계획 경로(점선) · 지나온 궤적(실선) · 기체
      map.addLayer({ id: 'uav-sensor', type: 'fill', source: 'uav-lines', filter: ['==', ['get', 'part'], 'sensor'],
        paint: { 'fill-color': UAV_COLOR, 'fill-opacity': 0.12, 'fill-outline-color': UAV_COLOR } });
      map.addLayer({ id: 'uav-route', type: 'line', source: 'uav-lines', filter: ['==', ['get', 'part'], 'route'],
        paint: { 'line-color': UAV_COLOR, 'line-width': 1.6, 'line-opacity': 0.7, 'line-dasharray': [3, 2] } });
      map.addLayer({ id: 'uav-trail', type: 'line', source: 'uav-lines', filter: ['==', ['get', 'part'], 'trail'],
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': UAV_COLOR, 'line-width': 3 } });
      map.addLayer({ id: 'uav-labels', type: 'symbol', source: 'uav', layout: {
        'icon-image': ['get', 'label'], 'icon-anchor': 'top', 'icon-offset': [0, 18], 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      }, paint: { 'icon-opacity': ['get', 'op'] } });
      map.addLayer({ id: 'uav', type: 'symbol', source: 'uav', layout: {
        'icon-image': ['get', 'icon'], 'icon-size': 0.9, 'icon-rotate': ['get', 'heading'], 'icon-rotation-alignment': 'map',
        'icon-allow-overlap': true, 'icon-ignore-placement': true,
      }, paint: { 'icon-opacity': ['get', 'op'] } });
      // 그리는 중
      map.addLayer({ id: 'draft-fill', type: 'fill', source: 'draft', filter: ['==', ['geometry-type'], 'Polygon'],
        paint: { 'fill-color': '#22e3ff', 'fill-opacity': 0.12 } });
      map.addLayer({ id: 'draft-line', type: 'line', source: 'draft', filter: ['!=', ['geometry-type'], 'Point'],
        paint: { 'line-color': '#22e3ff', 'line-width': 2.2, 'line-dasharray': [2, 2] } });
      map.addLayer({ id: 'draft-pt', type: 'circle', source: 'draft', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': 6, 'circle-color': '#22e3ff', 'circle-stroke-color': '#04070b', 'circle-stroke-width': 2 } });
      map.addLayer({ id: 'draft-label', type: 'symbol', source: 'draft-label', layout: {
        'icon-image': ['get', 'label'], 'icon-anchor': 'bottom', 'icon-offset': [0, -10], 'icon-allow-overlap': true, 'icon-ignore-placement': true,
      } });
      // 화력·유도 도구 오버레이: 위험반경·통제구역(면), 사격선·유도경로·LOS 구간(선), 지점, 라벨
      map.addLayer({ id: 'fire-fill', type: 'fill', source: 'fire', filter: ['==', ['get', 'fs'], 'area'],
        paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.14 } });
      map.addLayer({ id: 'fire-area-line', type: 'line', source: 'fire', filter: ['==', ['get', 'fs'], 'area'],
        paint: { 'line-color': ['get', 'color'], 'line-width': 2, 'line-dasharray': [4, 2] } });
      map.addLayer({ id: 'fire-line', type: 'line', source: 'fire', filter: ['all', ['==', ['get', 'fs'], 'line'], ['!=', ['get', 'dash'], true]],
        layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 2.8 } });
      map.addLayer({ id: 'fire-line-dash', type: 'line', source: 'fire', filter: ['all', ['==', ['get', 'fs'], 'line'], ['==', ['get', 'dash'], true]],
        paint: { 'line-color': ['get', 'color'], 'line-width': 2.2, 'line-dasharray': [3, 2] } });
      map.addLayer({ id: 'fire-pt', type: 'circle', source: 'fire', filter: ['==', ['get', 'fs'], 'pt'],
        paint: { 'circle-radius': 6, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#04070b', 'circle-stroke-width': 2 } });
      map.addLayer({ id: 'fire-label', type: 'symbol', source: 'fire', filter: ['==', ['get', 'fs'], 'label'], layout: {
        'text-field': ['get', 'label'], 'text-font': [MAP_FONT], 'text-size': 11, 'text-anchor': 'bottom', 'text-offset': [0, -0.4],
        'text-allow-overlap': true, 'text-ignore-placement': true },
        paint: { 'text-color': ['coalesce', ['get', 'color'], '#ffffff'], 'text-halo-color': '#04070b', 'text-halo-width': 1.6 } });
      // 야전 도구 오버레이: HLZ 반경·Bloodhound 점선 추적선·Geofence 경계·라벨
      map.addLayer({ id: 'field-fill', type: 'fill', source: 'field', filter: ['==', ['get', 'field'], 'area'],
        paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.1 } });
      map.addLayer({ id: 'field-area-line', type: 'line', source: 'field', filter: ['==', ['get', 'field'], 'area'],
        paint: { 'line-color': ['get', 'color'], 'line-width': ['coalesce', ['get', 'width'], 2] as never, 'line-dasharray': [5, 3] } });
      map.addLayer({ id: 'field-line', type: 'line', source: 'field', filter: ['all', ['==', ['get', 'field'], 'line'], ['!=', ['get', 'dash'], true]],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-width': ['coalesce', ['get', 'width'], 2.6] as never } });
      map.addLayer({ id: 'field-line-dash', type: 'line', source: 'field', filter: ['all', ['==', ['get', 'field'], 'line'], ['==', ['get', 'dash'], true]],
        paint: { 'line-color': ['get', 'color'], 'line-width': ['coalesce', ['get', 'width'], 2.2] as never, 'line-dasharray': [2, 2] } });
      map.addLayer({ id: 'field-pt', type: 'circle', source: 'field', filter: ['==', ['get', 'field'], 'pt'],
        paint: { 'circle-radius': 6, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#04070b', 'circle-stroke-width': 2 } });
      map.addLayer({ id: 'field-label', type: 'symbol', source: 'field', filter: ['==', ['get', 'field'], 'label'], layout: {
        'text-field': ['get', 'label'], 'text-font': [MAP_FONT], 'text-size': 11, 'text-anchor': 'bottom', 'text-offset': [0, -0.4],
        'text-allow-overlap': true, 'text-ignore-placement': true },
        paint: { 'text-color': ['coalesce', ['get', 'color'], '#ffffff'], 'text-halo-color': '#04070b', 'text-halo-width': 1.6 } });
      map.addLayer({ id: 'measure-line', type: 'line', source: 'measure', filter: ['==', ['geometry-type'], 'LineString'],
        paint: { 'line-color': '#f5b94a', 'line-width': 2, 'line-dasharray': [3, 2] } });
      map.addLayer({ id: 'measure-pt', type: 'circle', source: 'measure', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': 5, 'circle-color': '#f5b94a', 'circle-stroke-color': '#04070b', 'circle-stroke-width': 2 } });
      setReady(true);

      report();
    });

    // ── 길게 누르기 (터치) · 오른쪽 누르기 (마우스) ──
    const el = map.getCanvasContainer();
    let press: { x: number; y: number; timer: number; id: number } | null = null;
    let pointers = 0;
    let suppressClickUntil = 0;
    const cancel = () => { if (press) { window.clearTimeout(press.timer); press = null; } };
    const fire = (clientX: number, clientY: number, armed: boolean) => {
      const r = el.getBoundingClientRect();
      const ll = map.unproject([clientX - r.left, clientY - r.top]);
      suppressClickUntil = performance.now() + 700;
      navigator.vibrate?.(25);
      latest.current.onLongPress({ x: clientX, y: clientY }, [ll.lng, ll.lat], armed);
    };
    const down = (e: PointerEvent) => {
      pointers++;
      if (pointers > 1 || e.button !== 0 || latest.current.picking || latest.current.measuring) { cancel(); return; }
      const sx = e.clientX, sy = e.clientY;
      press = { x: sx, y: sy, id: e.pointerId, timer: window.setTimeout(() => { press = null; fire(sx, sy, true); }, LONG_PRESS_MS) };
    };
    const move = (e: PointerEvent) => {
      if (press && e.pointerId === press.id && Math.hypot(e.clientX - press.x, e.clientY - press.y) > LONG_PRESS_SLOP) cancel();
    };
    const up = () => { pointers = Math.max(0, pointers - 1); cancel(); };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('pointerleave', up);
    map.on('contextmenu', e => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      fire(e.point.x + r.left, e.point.y + r.top, false);
    });

    map.on('click', e => {
      if (performance.now() < suppressClickUntil) return;
      const cur = latest.current;
      const ll: LngLat = [e.lngLat.lng, e.lngLat.lat];
      if (cur.picking) { cur.onPick(ll); return; }
      if (cur.measuring) { cur.onMeasurePoint(ll); return; }
      const { x, y } = e.point;
      const r = el.getBoundingClientRect();
      const at = { x: x + r.left, y: y + r.top };
      const box: [[number, number], [number, number]] = [[x - TAP_PX, y - TAP_PX], [x + TAP_PX, y + TAP_PX]];
      // 내 위치 점은 HTML 마커(누름을 지도로 흘려보냄)라 지도 레이어 검색에 안 잡힌다. 화면 거리로 직접 판정한다
      if (cur.me) {
        const m = map.project([cur.me.lon, cur.me.lat]);
        if (Math.abs(m.x - x) <= TAP_PX && Math.abs(m.y - y) <= TAP_PX) { cur.onMeTap(at); return; }
      }
      const team = map.queryRenderedFeatures(box, { layers: ['team'] });
      if (team.length) { cur.onPositionTap(String(team[0].properties?.id), at); return; }
      const cams = map.queryRenderedFeatures(box, { layers: ['cctv'] });
      if (cams.length) {
        const p = cams[0].properties as Cctv;
        const [lon, lat] = (cams[0].geometry as GeoJSON.Point).coordinates;
        cur.onCctvTap({ id: p.id, name: p.name, url: p.url, road: p.road, lat, lon });
        return;
      }
      const objs = map.queryRenderedFeatures(box, { layers: ['obj-icons', 'obj-labels'] });
      if (objs.length) { cur.onObjectTap(String(objs[0].properties?.id), at); return; }
      const hits = map.queryRenderedFeatures(box, { layers: ['targets', 'labels'] }); // TN 글자를 눌러도 선택
      if (hits.length) { cur.onSelect(String(hits[0].properties?.id), at); return; }
      const shapes = map.queryRenderedFeatures([[x - 6, y - 6], [x + 6, y + 6]], { layers: [...LINE_KINDS.map(k => `obj-line-${k.id}`), 'obj-area-fill'] });
      if (shapes.length) { cur.onObjectTap(String(shapes[0].properties?.id), at); return; }
      cur.onSelect(null);
    });
    map.on('dragstart', () => latest.current.onUserMove());
    map.on('moveend', report);
    map.on('rotate', report);
    return () => {
      cancel();
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('pointerleave', up);
      map.remove();
      mapRef.current = null;
    };
  }, []);

  const source = (id: string) => mapRef.current?.getSource(id) as GeoJSONSource | undefined;

  useEffect(() => {
    mapRef.current?.setPadding(props.padding);
  }, [props.padding.left, props.padding.right, props.padding.top, props.padding.bottom]); // eslint-disable-line

  // 표적 + 팀원 + 공유 객체: 그림을 먼저 준비하고 넣는다 (없는 그림을 가리키면 빈 칸으로 그려지므로)
  const drawSeq = useRef(0);
  const nowBucket = Math.floor(props.now / 5000); // 흐려짐은 5초 단위로만 다시 계산
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const seq = ++drawSeq.current;
    const { targets, selectedId } = props;
    const objs = objectData(props.objects);
    const team = teamData(props.positions, props.now);
    const moving = movingContacts(props.objects);
    const hist = trackData(props.objects);
    ensureImages(map, targets, [...objs.images, ...team.images, ...PREDICT_IMAGES, ...hist.images]).then(() => {
      if (seq !== drawSeq.current || !mapRef.current) return;
      source('targets')?.setData(targetData(targets));
      source('leaders')?.setData(vectorData([...targets, ...moving]));
      const sel = targets.find(t => t.id === selectedId);
      // 예상 이동 지점: 이동 중인 접촉 보고는 항상, ATHENA 표적은 고른 것만 (전부 그리면 지도가 점으로 덮인다)
      source('predict')?.setData(predictData(sel ? [...moving, sel] : moving));
      source('hist')?.setData(hist.fc);
      source('selected')?.setData(fc(sel ? [pt([sel.longitude, sel.latitude], {})] : []));
      source('obj-pt')?.setData(objs.pts);
      source('obj-line')?.setData(objs.lines);
      source('obj-arrow')?.setData(fc(arrowHeads(map, objs.lines.features)));
      source('obj-area')?.setData(objs.areas);
      source('team')?.setData(team.fc);
      source('sos')?.setData(fc([...objs.sos, ...team.sos]));
    });
  }, [ready, props.targets, props.selectedId, props.symbolsVersion, props.objects, props.positions, nowBucket]); // eslint-disable-line

  useEffect(() => {
    if (!ready) return;
    const ao = props.ao;
    source('ao')?.setData(fc(ao ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: circle(ao.lat, ao.lon, ao.radius_nm, 96) }, properties: {} }] : []));
  }, [ready, props.ao]);

  useEffect(() => {
    if (!ready) return;
    const pts = props.measure;
    source('measure')?.setData(fc([
      ...pts.map(p => pt(p, {})),
      ...(pts.length === 2 ? [{ type: 'Feature' as const, geometry: { type: 'LineString' as const, coordinates: pts }, properties: {} }] : []),
    ]));
    // 거리·방위는 선 가운데에 붙인다
    measureMarker.current?.remove();
    measureMarker.current = null;
    if (pts.length === 2) {
      const [a, b] = pts;
      const nm = distanceNm(a[1], a[0], b[1], b[0]);
      const el = document.createElement('div');
      el.className = 'measure-tag';
      el.innerHTML = `<b>${nm.toFixed(2)}NM</b><span>${(nm * 1.852).toFixed(nm * 1.852 < 10 ? 2 : 1)}km · ${pad3(bearingDeg(a[1], a[0], b[1], b[0]))}°</span>`;
      measureMarker.current = new Marker({ element: el, anchor: 'center' }).setLngLat([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]).addTo(mapRef.current!);
    }
    mapRef.current!.getCanvas().style.cursor = (props.measuring || props.picking) ? 'crosshair' : '';
  }, [ready, props.measure, props.measuring, props.picking]);

  useEffect(() => {
    if (!ready) return;
    const d = props.draft;
    const feats: GeoJSON.Feature[] = d ? d.pts.map(p => pt(p, {})) : [];
    let text = '', at: LngLat | null = null;
    if (d && d.kind === 'circle' && d.pts.length >= 2) {
      // 원형: 첫 점이 중심, 마지막 점까지가 반경
      const r = metersBetween(d.pts[0], d.pts[d.pts.length - 1]);
      feats.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [circlePolygon(d.pts[0], r)] }, properties: {} });
      feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [d.pts[0], d.pts[d.pts.length - 1]] }, properties: {} });
      text = `반경 ${fmtLength(r)} · ${fmtArea(Math.PI * r * r)}`;
      at = d.pts[d.pts.length - 1];
    } else if (d && d.pts.length >= 2) {
      const area = d.kind === 'area' && d.pts.length >= 3;
      feats.push(area
        ? { type: 'Feature', geometry: { type: 'Polygon', coordinates: [[...d.pts, d.pts[0]]] }, properties: {} }
        : { type: 'Feature', geometry: { type: 'LineString', coordinates: d.pts }, properties: {} });
      text = area ? fmtArea(polygonArea(d.pts)) : fmtLength(lineLength(d.pts));
      at = area ? ringCenter(d.pts) : d.pts[d.pts.length - 1];
    }
    source('draft')?.setData(fc(feats));
    const map = mapRef.current!;
    if (text && at) {
      const key = textKey(text.slice(0, 40));
      const point = at;
      ensureImages(map, [], [{ key, text: text.slice(0, 40) }]).then(() => {
        source('draft-label')?.setData(fc([pt(point, { label: key })]));
      });
    } else {
      source('draft-label')?.setData(fc([]));
    }
    source('draft-arrow')?.setData(fc(d && d.kind === 'line' && d.pts.length >= 2
      ? arrowHeads(mapRef.current!, [{ type: 'Feature', geometry: { type: 'LineString', coordinates: d.pts }, properties: { color: '#22e3ff' } }]) : []));
  }, [ready, props.draft]);

  useEffect(() => {
    if (!ready) return;
    const feats = (props.fireOverlay?.features || []) as unknown as GeoJSON.Feature[];
    source('fire')?.setData(fc(feats));
  }, [ready, props.fireOverlay]);

  useEffect(() => {
    if (!ready) return;
    const feats = (props.fieldOverlay?.features || []) as unknown as GeoJSON.Feature[];
    source('field')?.setData(fc(feats));
  }, [ready, props.fieldOverlay]);

  useEffect(() => {
    if (!ready) return;
    const g = props.guideLine;
    source('guide')?.setData(fc(g ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: g }, properties: {} }] : []));
  }, [ready, props.guideLine]);

  useEffect(() => {
    if (!ready) return;
    const r = props.route;
    const feats: GeoJSON.Feature[] = [];
    if (r && r.coords.length) {
      const p = { mode: r.mode };
      feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: r.coords.length > 1 ? r.coords : [r.coords[0], r.coords[0]] }, properties: { ...p, part: 'road' } });
      feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [r.start, r.coords[0]] }, properties: { ...p, part: 'link' } });
      feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: [r.coords[r.coords.length - 1], r.end] }, properties: { ...p, part: 'link' } });
      for (const t of r.turns) feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: t }, properties: { ...p, part: 'turn' } });
    }
    source('route')?.setData(fc(feats));
  }, [ready, props.route]);


  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    map.setLayoutProperty('sat', 'visibility', props.base === 'sat' ? 'visible' : 'none');
    for (const id of OSM_LAYER_IDS) {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', props.base === 'osm' ? 'visible' : 'none');
    }
    const topo = props.base === 'topo';
    for (const id of TOPO_LAYER_IDS) {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', topo ? 'visible' : 'none');
    }
    for (const id of LABEL_LAYER_IDS) {
      const lp = labelPaint(id, topo);
      map.setPaintProperty(id, 'text-color', lp.color);
      map.setPaintProperty(id, 'text-halo-color', lp.halo);
    }
    const gp = gridPaint(topo || props.base === 'osm');
    map.setPaintProperty('mgrs-line', 'line-color', gp.line);
    map.setPaintProperty('mgrs-label', 'text-color', gp.text);
    map.setPaintProperty('mgrs-label', 'text-halo-color', gp.halo);
    // 야간(적색) 화면에서 밝은 지형도를 더 어둡게 하려고 바탕을 클래스로 알린다 (glass.css)
    map.getContainer().classList.toggle('base-topo', topo);
  }, [ready, props.base]);

  // 등고선: 지형도에서는 늘, 다른 바탕에서는 켰을 때만
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const show = props.base === 'topo' || props.contours;
    for (const id of CONTOUR_LAYERS) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', show ? 'visible' : 'none');
  }, [ready, props.base, props.contours]);

  // MGRS 격자: 켜져 있으면 화면이 멈출 때마다 보이는 범위의 선을 다시 계산한다
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    for (const id of GRID_LAYERS) map.setLayoutProperty(id, 'visibility', props.grid ? 'visible' : 'none');
    if (!props.grid) return;
    const update = () => {
      const b = map.getBounds();
      (map.getSource('mgrs-grid') as GeoJSONSource).setData(mgrsGrid([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()], Math.floor(map.getZoom())));
    };
    update();
    map.on('moveend', update);
    return () => { map.off('moveend', update); };
  }, [ready, props.grid]);

  // 공공 CCTV: 켜져 있으면 화면이 멈출 때마다 보이는 범위의 목록을 게이트웨이에서 받는다
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const src = map.getSource('cctv') as GeoJSONSource;
    if (!props.cctv) { src.setData(fc([])); return; }
    let seq = 0;
    const update = () => {
      const mine = ++seq;
      if (map.getZoom() < CCTV_MIN_ZOOM) { src.setData(fc([])); return; }
      const b = map.getBounds();
      const bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()].map(v => v.toFixed(4)).join(',');
      api<{ cameras: Cctv[] }>(latest.current.token, `/api/cctv?bbox=${bbox}`)
        .then(r => { if (mine === seq) src.setData(fc(r.cameras.map(c => pt([c.lon, c.lat], { id: c.id, name: c.name, url: c.url, road: c.road })))); })
        .catch(() => { /* 통신 불가면 지난 점을 그대로 둔다 */ });
    };
    update();
    map.on('moveend', update);
    return () => { seq++; map.off('moveend', update); };
  }, [ready, props.cctv]);

  // 3D 전환: 켜면 기울이고 지형·음영·건물을, 끄면 평면으로 되돌린 뒤 기울이기를 다시 막는다
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    for (const id of LAYERS_3D) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', props.view3d ? 'visible' : 'none');
    for (const [id, vis] of Object.entries(buildingVisibility(props.view3d, props.buildings))) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', vis);
    if (props.view3d) {
      map.setMaxPitch(75);
      map.setTerrain({ source: 'dem', exaggeration: 1.5 });
      if (map.getPitch() < 10) map.easeTo({ pitch: 60, duration: 700 });
    } else {
      map.setTerrain(null);
      if (map.getPitch() > 0) {
        map.easeTo({ pitch: 0, duration: 500 });
        map.once('moveend', () => { if (!latest.current.view3d) map.setMaxPitch(0); });
      } else {
        map.setMaxPitch(0);
      }
    }
  }, [ready, props.view3d, props.buildings]);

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

  // 내 위치 방위 원: 지도 정렬 마커라 지도를 돌려도 진북을 가리킨다. 바늘만 내 방위로 돌린다
  useEffect(() => {
    const map = mapRef.current;
    const me = props.me;
    if (!ready || !map || !props.compass || !me) {
      roseMarker.current?.remove();
      roseMarker.current = null;
      return;
    }
    if (!roseMarker.current) {
      const el = document.createElement('div');
      el.className = 'compass-rose';
      el.innerHTML = compassRoseSvg();
      roseMarker.current = new Marker({ element: el, rotationAlignment: 'map', pitchAlignment: 'map' }).setLngLat([me.lon, me.lat]).addTo(map);
    }
    roseMarker.current.setLngLat([me.lon, me.lat]);
    const el = roseMarker.current.getElement();
    const h = compassHeading == null ? null : Math.round(compassHeading) % 360;
    const needle = el.querySelector('#rose-needle');
    needle?.setAttribute('transform', `rotate(${h ?? 0} 200 200)`);
    needle?.setAttribute('visibility', h != null ? 'visible' : 'hidden');
    const txt = el.querySelector('#rose-hdg');
    if (txt) txt.textContent = h != null ? `${pad3(h)}°` : '';
  }, [ready, props.me, props.compass, compassHeading]);

  // 현장 사진·영상 썸네일: 표적(또는 접촉 보고) 위에 가장 최근 것 한 장을 작게 올린다.
  // 같은 표적에 여러 장이면 장수를 붙인다. 누르면 그 보고의 상세(큰 사진·영상)가 열린다.
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const shown = new Map(props.targets.map(t => [t.id, t]));
    const groups = new Map<string, { lngLat: [number, number]; items: SharedObject[] }>();
    for (const o of props.objects) {
      const f = o.data.file;
      if (!f?.url || !/^(image|video)\//.test(f.mime || '') || o.data.geom?.type !== 'Point') continue;
      const t = o.data.target_id ? shown.get(String(o.data.target_id)) : undefined;
      const key = t ? `t:${t.id}` : `o:${o.id}`;
      const g = groups.get(key) || { lngLat: t ? [t.longitude, t.latitude] : o.data.geom.coordinates as [number, number], items: [] };
      g.items.push(o);
      groups.set(key, g);
    }
    const live = mediaMarkers.current;
    for (const [key, m] of live) if (!groups.has(key)) { m.marker.remove(); live.delete(key); }
    for (const [key, g] of groups) {
      g.items.sort((a, b) => b.created_at.localeCompare(a.created_at));
      const newest = g.items[0];
      const cur = live.get(key);
      const sig = `${newest.id}:${newest.data.thumb ? 1 : 0}:${newest.pending ? 1 : 0}`;
      if (cur && cur.objId === sig && cur.count === g.items.length) { cur.marker.setLngLat(g.lngLat); continue; }
      cur?.marker.remove();
      const f = newest.data.file!;
      const thumb = typeof newest.data.thumb === 'string' && newest.data.thumb.startsWith('data:image/') ? newest.data.thumb : '';
      const el = document.createElement('button');
      el.type = 'button';
      el.className = `media-pin${newest.pending ? ' pending' : ''}${thumb ? '' : ' blank'}`;
      el.title = `${newest.data.label || '현장 사진·영상'} · ${newest.callsign || newest.author_name}`;
      const video = (f.mime || '').startsWith('video');
      // 원본은 받지 않는다. 썸네일이 아직 없으면 그림 없이 아이콘만 둔다
      if (thumb) {
        const img = document.createElement('img');
        img.alt = ''; img.draggable = false; img.src = thumb;
        el.appendChild(img);
      } else if (!video) {
        const cam = document.createElement('i'); cam.className = 'media-pin-cam'; el.appendChild(cam);
      }
      if (video) { const b = document.createElement('i'); b.className = 'media-pin-play'; el.appendChild(b); }
      if (g.items.length > 1) { const n = document.createElement('b'); n.textContent = String(g.items.length); el.appendChild(n); }
      const id = newest.id;
      el.addEventListener('click', e => { e.stopPropagation(); latest.current.onObjectTap(id); });
      el.addEventListener('pointerdown', e => e.stopPropagation());
      live.set(key, { objId: sig, count: g.items.length, marker: new Marker({ element: wrapPin(el), anchor: 'bottom', offset: [0, -PIN_LIFT] }).setLngLat(g.lngLat).addTo(map) });
    }
  }, [ready, props.targets, props.objects]); // eslint-disable-line react-hooks/exhaustive-deps

  // 드론 정찰 (1초마다 바뀐다 — 표적·객체 그리기와 따로 둔다)
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const d = uavData(props.uavs || []);
    ensureImages(map, [], d.images).then(() => {
      source('uav-lines')?.setData(d.lines);
      source('uav')?.setData(d.crafts);
    });
  }, [ready, props.uavs]); // eslint-disable-line react-hooks/exhaustive-deps

  // 이동궤적: 선 + 시각 눈금 (지도 글꼴이 없어 눈금 글자는 DOM 마커로 올린다)
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const pts = props.trail || [];
    const ticks = pts.length >= 2 ? trailTicks(pts) : [];
    source('trail')?.setData(fc(pts.length >= 2 ? [
      { type: 'Feature', geometry: { type: 'LineString', coordinates: pts.map(q => [q.lon, q.lat]) }, properties: {} },
      ...ticks.map(q => pt([q.lon, q.lat], {})),
    ] : []));
    for (const m of trailMarkers.current) m.remove();
    // 여러 날에 걸친 궤적(경로추적 기간 조회)은 시각만으로 구분이 안 되므로 날짜를 붙인다
    const multiDay = pts.length >= 2 && new Date(pts[0].t).toDateString() !== new Date(pts[pts.length - 1].t).toDateString();
    const label = (t: number) => (multiDay ? `${new Date(t).getMonth() + 1}/${new Date(t).getDate()} ${clock(t)}` : clock(t));
    trailMarkers.current = ticks.map((q, i) => {
      const el = document.createElement('div');
      el.className = `trail-tick${i === 0 ? ' start' : i === ticks.length - 1 ? ' end' : ''}`;
      el.textContent = i === 0 ? `출발 ${label(q.t)}` : label(q.t);
      return new Marker({ element: el, anchor: 'bottom', offset: [0, -8] }).setLngLat([q.lon, q.lat]).addTo(map);
    });
  }, [ready, props.trail]);

  return <div ref={container} className="map-root" />;
});

export default MapView;
