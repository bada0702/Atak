import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useGateway, type Environment } from './athena';
import { useOutbox } from './core/outbox';
import { meshService } from './core/meshcore/meshService';
import { PositionThrottle } from './core/meshcore/linkRouter';
import type { OutboxFallbackBridge } from './core/meshcore/meshcoreTransport';
import { clock, trailLengthKm, useTrails, type TrailPt } from './core/trail';
import { activeSos, TacProvider, useTac, type Ctl, type Tac, type Theme } from './core/tactical';
import type { Reference } from './estimate';
import { SosBanner, SosButton } from './features/Sos';
import NavPanel, { fmtT, type NavMode } from './features/NavPanel';
import { requestRoute, useRoute } from './route/useRoute';
import { fmtM, type RouteResponse } from './route/engine';
import { circlePolygon, fmtArea, fmtLength, lineLength, metersBetween, polygonArea } from './map/measure';
import { relocateDraft } from './features/TargetStatus';
import { IncomingPopups } from './features/Incoming';
import { geomCenter, hhmm, isTargetReport, madeTargetName, ObjectDetail, ObjectSheet, RequestSheet, type Draft, type DraftKind } from './features/sheets';
import { age, bearingDeg, distanceNm, mgrs, pad3, useGeolocation } from './geo';
import { MARKERS, markerSvg } from './map/marks';
import MapView, { type BaseLayer, type LngLat, type MapHandle, type MapViewState, type ScreenPt } from './map/MapView';
import { setSymbols, svgUri, type SymbolDef } from './map/ntds';
import MapScreen from './screens/MapScreen';
import { Status, Tasks, useTaskBadge, type PageProps } from './screens/Pages';
import { Comms, Team } from './screens/Shared';
import WeatherScreen from './screens/Weather';
import HudScreen, { askCompass } from './screens/Hud';
import Copilot from './screens/Copilot';
import Settings from './screens/Settings';
import Sync from './screens/Sync';
import TrackHistory from './screens/TrackHistory';
import { AlertOverlay } from './features/Alert';
import { TaskSheet } from './features/TaskSheet';
import { CctvSheet } from './features/CctvSheet';
import FireSupportSheet from './features/FireSupportSheet';
import FieldKitSheet, { type BloodhoundTarget, type FieldKitTab } from './features/FieldKitSheet';
import MedevacSheet from './features/MedevacSheet';
import { opsCounts, type OpsStepKey } from './features/opsFlow';
import { hlzMarkerData, makeMedevacState, type MedevacState } from './features/medevac';
import { analyzeHlzElevations, hlzOverlayFeatures, sampleHlz, type HlzAssessment } from './map/hlz';
import {
  bloodhoundOverlay, buildGeofenceRules, computeBloodhound, evaluateGeofences, geofenceOverlayFeatures,
  shapeFromAreaObject, type FieldOverlay, type FieldOverlayFeature, type GeofenceEvent, type GeofenceMode,
  type GeofenceRule, type GeofenceTrack, type LocalGeofenceRule,
} from './features/fieldTools';
import {
  computeFirePicture, makeFireState, zonesFromObjects,
  type FireOverlay, type FirePickField, type FireState, type FireTab, type Friendly, type SafetyWarning, type TargetPoint,
} from './features/fireSupport';
import { analyzeLineOfSight, createDemSampler, sampleElevations, type DemSampler, type LosProfile } from './map/los';
import { UavHud } from './features/UavHud';
import { api } from './core/api';
import { clearLocalData, EMBED_ADMIN, forgetOffline, loadSession, logoutRemote, refreshSession, refreshToken, saveSession, tokenExpiry } from './session';
import { isNative, postNative } from './native';
import { apolloTwin, contactMotion, isOwnShip, statusOf, targetLabel, TYPE_KO, type SessionInfo, type SharedObject, type Target, type Cctv } from './types';
import Login from './ui/Login';
import NavDial, { SCREENS, type ScreenKey } from './ui/NavDial';

const SCREEN_KEYS = SCREENS.map(s => s.key) as string[];
import RadialMenu, { type RadialItem } from './ui/RadialMenu';
import { ToastProvider, useToast } from './ui/Toast';
import { useLink } from './useLink';

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [ms]);
  return now;
}

function useViewport() {
  const [size, setSize] = useState({ w: window.innerWidth, h: window.innerHeight });
  useEffect(() => {
    const on = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return size;
}

/** 단말 설정 (이 단말에만 저장) */
function usePref<T extends string | boolean>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? initial : (typeof initial === 'boolean' ? (raw === '1') as T : raw as T);
    } catch { return initial; }
  });
  const set = useCallback((x: T) => {
    setV(x);
    try { localStorage.setItem(key, typeof x === 'boolean' ? (x ? '1' : '0') : String(x)); } catch { /* 무시 */ }
  }, [key]);
  return [v, set];
}

/** 화력·유도 계산에 쓰는 지점 고도(DEM) — 같은 지점은 한 번만 읽고, 실패(null)도 기억한다 */
function useDemElevations(sampler: DemSampler | null, points: ({ lat: number; lon: number } | null)[]): Record<string, number | null> {
  const keys = points.map(p => (p ? `${p.lat.toFixed(5)},${p.lon.toFixed(5)}` : '')).join('|');
  const [vals, setVals] = useState<Record<string, number | null>>({});
  useEffect(() => {
    if (!sampler || !keys) return;
    let alive = true;
    const unique = new Map<string, { lat: number; lon: number }>();
    for (const p of points) if (p) unique.set(`${p.lat.toFixed(5)},${p.lon.toFixed(5)}`, p);
    const missing = [...unique.keys()].filter(k => !(k in vals));
    if (!missing.length) return;
    Promise.all(missing.map(async k => [k, await sampler.elevationAt(unique.get(k)!.lat, unique.get(k)!.lon)] as const))
      .then(entries => {
        if (!alive) return;
        setVals(v => {
          const n = { ...v };
          for (const [k, e] of entries) n[k] = e;
          return n;
        });
      });
    return () => { alive = false; };
  }, [sampler, keys]); // eslint-disable-line react-hooks/exhaustive-deps
  return vals;
}

export default function App() {
  const [session, setSession] = useState<SessionInfo | null>(loadSession);

  const signIn = (s: SessionInfo) => {
    saveSession(s);
    setSession(s);
  };
  const signOut = useCallback(() => {
    const s = loadSession();
    // 서버에도 토큰 폐기를 알린다 (오프라인이면 무시). 로컬은 세션·오프라인 토큰·캐시·보낼 함을 모두 지운다
    if (s?.token) void logoutRemote(s.token);
    if (s?.user?.id) void clearLocalData(s.user.id);
    saveSession(null);
    setSession(null);
  }, []);

  // 시작할 때 서버에 세션 확인 (폐기된 토큰이면 로그인 화면으로)
  useEffect(() => {
    const s = loadSession();
    if (!s) return;
    refreshSession(s).then(fresh => {
      if (fresh) return signIn(fresh);
      forgetOffline(s.user.id); // 서버가 거부한 세션은 오프라인 로그인에도 쓰지 않는다
      signOut();
    });
  }, [signOut]);

  // 관리자 대시보드 안에서는 로그인 화면 대신 안내만 (세션은 대시보드가 준다)
  if (EMBED_ADMIN && !session) return <div className="embed-empty">관리자 세션이 없습니다. 관리자 대시보드에 다시 로그인하세요.</div>;
  return (
    <ToastProvider>
      {session ? <Tactical key={session.user.id} session={session} onLogout={signOut} onSession={signIn} /> : <Login onLogin={signIn} />}
    </ToastProvider>
  );
}

type Follow = { kind: 'me' } | { kind: 'target'; id: string } | { kind: 'pos'; id: string } | null;
type Guide = { kind: 'target' | 'pos' | 'obj'; id: string } | { kind: 'point'; at: LngLat; label: string } | null;
/** 그리는 중 아래 막대에 보일 측정값 */
function drawInfo(kind: 'line' | 'area' | 'circle', pts: LngLat[]): string {
  if (kind === 'circle') {
    if (pts.length < 2) return '지도를 눌러 반경을 정하세요';
    const r = metersBetween(pts[0], pts[1]);
    return `반경 ${fmtLength(r)} · 면적 ${fmtArea(Math.PI * r * r)}`;
  }
  if (kind === 'area') return pts.length >= 3 ? `점 ${pts.length}개 · 면적 ${fmtArea(polygonArea(pts))} · 둘레 ${fmtLength(lineLength([...pts, pts[0]]))}` : `점 ${pts.length}개`;
  return pts.length >= 2 ? `점 ${pts.length}개 · 길이 ${fmtLength(lineLength(pts))}` : `점 ${pts.length}개`;
}

type Mode = { type: 'place'; kind: DraftKind | 'request' } | { type: 'draw'; kind: 'line' | 'area' | 'circle'; pts: LngLat[] }
  | { type: 'relocate'; id: string } // relocate: 접촉 보고 재관측 — 새 위치를 지도에서 찍거나 내 위치로
  | { type: 'fire-pick'; field: FirePickField } // fire-pick: 화력·유도 도구의 지점(발사점·표적·경유점…) 지정
  | { type: 'hlz-pick' } // hlz-pick: 야전키트 HLZ 경사도 후보 지점 지정
  | { type: 'medevac-pick' } // medevac-pick: 9-Line L1 픽업 지점 지정
  | { type: 'uav'; pts: LngLat[] } | null; // uav: 드론 정찰 경로 — 경유점을 찍고 출격

// 야전 도구(Geofence 경계 규칙)는 이 단말에 저장한다
const GEOFENCE_KEY = 'athena_geofence_rules';
function loadGeofenceRules(): Record<string, LocalGeofenceRule> {
  try {
    const raw = localStorage.getItem(GEOFENCE_KEY);
    if (!raw) return {};
    const p = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, LocalGeofenceRule> = {};
    for (const [id, v] of Object.entries(p || {})) {
      if (!v || typeof v !== 'object') continue;
      const m = (v as { mode?: unknown }).mode;
      const s = (v as { sound?: unknown }).sound;
      out[id] = { ...(m === 'enemy-enter' || m === 'friendly-exit' || m === null ? { mode: m as GeofenceMode | null } : {}), ...(typeof s === 'boolean' ? { sound: s } : {}) };
    }
    return out;
  } catch { return {}; }
}

/** Geofence 경보음 (짧은 삐-삐) — 자동 재생이 막혀도 배너·토스트는 그대로 뜬다 */
function playGeofenceBeep(mode: GeofenceMode): void {
  try {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
    const t0 = ctx.currentTime + 0.02;
    const freqs = mode === 'enemy-enter' ? [920, 700, 920] : [560, 760];
    freqs.forEach((f, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'square'; o.frequency.value = f;
      const at = t0 + i * 0.22;
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(0.1, at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.17);
      o.connect(g); g.connect(ctx.destination);
      o.start(at); o.stop(at + 0.2);
    });
    window.setTimeout(() => { void ctx.close().catch(() => {}); }, 1600);
  } catch { /* 소리를 낼 수 없어도 배너가 알린다 */ }
}
const FIRE_PICK_KO: Record<FirePickField, string> = {
  origin: '발사점(원점)', target: '표적(탄착점)', launch: '발사점', 'guide-wp': '경유점(IP)',
  'guide-target': '유도 표적', 'los-from': '관측자', 'los-to': '표적', 'zone-center': '구역 중심',
};
type SheetState =
  | { type: 'object'; draft: Draft }
  | { type: 'request'; at: LngLat | null; target?: Target | null; initial?: Parameters<typeof RequestSheet>[0]['initial']; mission?: { id: string; title: string } }
  | { type: 'task'; targetId: string }
  | { type: 'detail'; id: string }
  | { type: 'cctv'; cam: Cctv }
  | null;
type Radial = { x: number; y: number; items: RadialItem[]; title: string; subtitle?: string; armed: boolean; routeKey?: string } | null;

const DIAL_W = 72;
const GAP = 6;
const POS_INTERVAL = { lte: 3000, sat: 12000 };
/** 메시 모드 하트비트 주기 (이동 60초 / 정지 300초 설계 4.7 — 정지 시에는 스로틀이 60초 간격만 허용) */
const MESH_HB_MS = 60_000;
const RENEW_BEFORE_MS = 2 * 3_600_000; // 토큰 만료 2시간 전부터 갱신
const RENEW_RETRY_MS = 5 * 60_000; // 갱신 실패 시 다시 시도하는 간격
const POS_HEARTBEAT_MS = 20_000;

/* 원형 메뉴 아이콘 */
const I = {
  marker: <svg viewBox="0 0 24 24"><path d="M12 21s-7-6.2-7-11.5A7 7 0 0 1 19 9.5C19 14.8 12 21 12 21z" /><circle cx="12" cy="9.5" r="2.5" /></svg>,
  contact: <svg viewBox="0 0 24 24"><path d="M12 3l9 9-9 9-9-9z" /><path d="M12 8v5M12 16v.5" /></svg>,
  request: <svg viewBox="0 0 24 24"><path d="M4 12h16M12 4v16" /><circle cx="12" cy="12" r="9" /></svg>,
  guide: <svg viewBox="0 0 24 24"><path d="M3 11l18-8-8 18-2-8z" /></svg>,
  // 이동궤적: 시간 눈금이 찍힌 지나온 궤적 (경로 아이콘과 구분)
  trail: <svg viewBox="0 0 24 24"><path d="M3 19c3-1 4-5 7-6s5 2 8-1 2-6 3-7" strokeDasharray="2 2.5" /><circle cx="3" cy="19" r="1.6" /><circle cx="10" cy="13" r="1.6" /><circle cx="21" cy="5" r="1.6" /></svg>,
  route: <svg viewBox="0 0 24 24"><circle cx="6" cy="19" r="2" /><circle cx="18" cy="5" r="2" /><path d="M8 19h7a3.5 3.5 0 0 0 0-7H9a3.5 3.5 0 0 1 0-7h7" /></svg>,
  walk: <svg viewBox="0 0 24 24"><circle cx="13" cy="4" r="2" /><path d="M10 21l2-6 3 3v3M9 12l2-4 4 2 2 3M11 8l-3 2-1 3" /></svg>,
  car: <svg viewBox="0 0 24 24"><path d="M4 16v-4l2-5h12l2 5v4z" /><circle cx="7.5" cy="16.5" r="1.8" /><circle cx="16.5" cy="16.5" r="1.8" /><path d="M4 12h16" /></svg>,
  measure: <svg viewBox="0 0 24 24"><path d="M3 17L17 3l4 4L7 21z" /><path d="M7 13l2 2M10 10l2 2M13 7l2 2" /></svg>,
  area: <svg viewBox="0 0 24 24"><path d="M4 7l7-4 9 5-2 11-11 2z" /></svg>,
  circle: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5" /><circle cx="12" cy="12" r="1.4" /><path d="M12 12h8.5" strokeDasharray="2 2" /></svg>,
  line: <svg viewBox="0 0 24 24"><path d="M3 18l6-8 5 4 7-10" /><circle cx="3" cy="18" r="1.5" /><circle cx="21" cy="4" r="1.5" /></svg>,
  uav: <svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17" /><circle cx="6" cy="6" r="3" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><circle cx="18" cy="18" r="3" /></svg>,
  share: <svg viewBox="0 0 24 24"><circle cx="6" cy="12" r="2.5" /><circle cx="18" cy="6" r="2.5" /><circle cx="18" cy="18" r="2.5" /><path d="M8.2 11l7.6-3.8M8.2 13l7.6 3.8" /></svg>,
  detail: <svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="2" /><path d="M8 9h8M8 13h8M8 17h5" /></svg>,
  lock: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="2" /><path d="M12 2v4M12 18v4M2 12h4M18 12h4" /></svg>,
  isr: <svg viewBox="0 0 24 24"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></svg>,
  fires: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3" /><path d="M12 1v5M12 18v5M1 12h5M18 12h5" /></svg>,
  msg: <svg viewBox="0 0 24 24"><path d="M4 5h16v11H9l-5 4z" /></svg>,
  photo: <svg viewBox="0 0 24 24"><rect x="3" y="7" width="18" height="13" rx="2" /><circle cx="12" cy="13.5" r="3.5" /><path d="M8 7l2-3h4l2 3" /></svg>,
  me: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3" /><circle cx="12" cy="12" r="8" /></svg>,
  compass: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M12 5l2.5 7h-5z" /><path d="M12 19l-2.5-7h5z" /></svg>,
  info: <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7.5v.5" /></svg>,
  plus: <svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>,
  med: <svg viewBox="0 0 24 24"><path d="M9 3h6v6h6v6h-6v6H9v-6H3V9h6z" /></svg>,
  edit: <svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z" /><path d="M13.5 6.5l4 4" /></svg>,
  del: <svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></svg>,
};
const markerIcon = (id: string) => <img src={svgUri(markerSvg(id, 48))} width={24} height={24} alt="" />;

function Tactical({ session, onLogout, onSession }: { session: SessionInfo; onLogout(): void; onSession(s: SessionInfo): void }) {
  const toast = useToast();
  const user = session.user;
  const { targets, objects, positions, uavs, link, setProfile, sendPos, applyLocal, resync, syncing, sendPtt } = useLink(session.token, user.id, onLogout);
  // outbox 폴백: LTE 가 끊긴 동안(linkRouter mode ≠ lte) 허용 항목만 MeshCore 로 보낸다
  const modeRef = useRef(link.mode);
  modeRef.current = link.mode;
  const outboxFallback = useMemo<OutboxFallbackBridge>(() => ({
    active: () => modeRef.current !== 'lte',
    send: e => meshService.sendEntry(e),
  }), []);
  const outbox = useOutbox(session.token, user.id, (e, reason) => toast(`${e.label} 거절됨: ${reason}`, 'bad', 6000), (res) => {
    // 객체를 돌려준 응답만 반영한다 (삭제 응답 {success, id} 는 객체가 아니다)
    if (res && res.id && res.data && typeof res.data === 'object') applyLocal(res);
  }, outboxFallback);
  const now = useNow();
  const vp = useViewport();
  const map = useRef<MapHandle>(null);

  // 관리자 대시보드 안에서는 이 PC 위치를 팀에 보내지 않는 것이 기본 (단말 설정과 따로 기억)
  const [sharing, setSharing] = usePref(EMBED_ADMIN ? 'athena_admin_share' : 'athena_mobile_share', !EMBED_ADMIN);
  // 공유를 끄면 앱의 백그라운드 위치 수집(포그라운드 서비스·알림)도 멈춘다
  const geo = useGeolocation(sharing);
  const [theme, setTheme] = usePref<Theme>('athena_mobile_theme', 'dusk');
  const [navMode, setNavMode] = usePref<NavMode>('athena_nav_mode', 'walk');
  const [mySymbol, setMySymbol] = usePref('athena_mobile_symbol', 'per');
  // 지도 조작 기둥 펼침 (접으면 단추 하나만 남아 지도를 덜 가린다)
  const [ctlOpen, setCtlOpen] = usePref<boolean>('athena_map_ctl_open', true);
  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  const ctl: Ctl = { setProfile, logout: onLogout, resync, syncing, updateSession: patch => onSession({ ...session, ...patch }), sharing, setSharing, theme, setTheme, mySymbol, setMySymbol };

  const [screen, setScreen] = useState<ScreenKey>(() => {
    const s = EMBED_ADMIN ? new URLSearchParams(location.search).get('screen') : null;
    return (s && SCREEN_KEYS.includes(s as ScreenKey) ? s : 'map') as ScreenKey;
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [follow, setFollow] = useState<Follow>(null);
  const [base, setBase] = useState<BaseLayer>('vector');
  const [view3d, setView3d] = usePref<boolean>('athena_map_3d', false);
  const cycleBase = () => setBase(b => (b === 'vector' ? 'osm' : b === 'osm' ? 'sat' : b === 'sat' ? 'topo' : 'vector'));
  const [grid, setGrid] = usePref<boolean>('athena_mobile_grid', false);
  const [contours, setContours] = usePref<boolean>('athena_mobile_contours', false);
  const [cctv, setCctv] = usePref<boolean>('athena_mobile_cctv', false);
  const [view, setView] = useState<MapViewState>({ zoom: 11, bearing: 0, lat: 37.45 });
  const [measuring, setMeasuring] = useState(false);
  const [measure, setMeasure] = useState<LngLat[]>([]);
  // 화력·유도 도구 (CFF·수정사격·유도·LOS·NFA/RFA)
  const [fire, setFire] = useState<FireState | null>(null);
  const [fireOpen, setFireOpen] = useState(false);
  const [fireOverlay, setFireOverlay] = useState<FireOverlay | null>(null);
  const [fireWarnings, setFireWarnings] = useState<SafetyWarning[]>([]);
  const [losState, setLosState] = useState<{ key: string; profile: LosProfile | null; loading: boolean } | null>(null);
  // 야전키트: HLZ 경사도 · Bloodhound 추적 · Geofence 경계 / 9-Line MEDEVAC
  const [fieldKitOpen, setFieldKitOpen] = useState(false);
  const [fieldKitTab, setFieldKitTab] = useState<FieldKitTab>('hlz');
  const [hlzPoint, setHlzPoint] = useState<{ lat: number; lon: number } | null>(null);
  const [hlzState, setHlzState] = useState<{ key: string; loading: boolean; assessment: HlzAssessment | null } | null>(null);
  const [focusAreaId, setFocusAreaId] = useState<string | null>(null);
  const [medevac, setMedevac] = useState<MedevacState | null>(null);
  const [medevacOpen, setMedevacOpen] = useState(false);
  const [bloodhound, setBloodhound] = useState<BloodhoundTarget | null>(null);
  const [localGeofence, setLocalGeofence] = useState<Record<string, LocalGeofenceRule>>(loadGeofenceRules);
  const geofencePrev = useRef<Record<string, boolean>>({});
  const [geofenceEvents, setGeofenceEvents] = useState<GeofenceEvent[]>([]);
  const [geofenceAlarmRules, setGeofenceAlarmRules] = useState<Record<string, number>>({});
  const demSampler = useMemo(() => createDemSampler({ origin: location.origin, token: () => session.token }), [session.token]);
  // Esc: 측정·선/구역 그리기 끝내기 (PC)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return;
      setMeasuring(false); setMeasure([]);
      setMode(m => (m?.type === 'draw' || m?.type === 'place' || m?.type === 'hlz-pick' || m?.type === 'medevac-pick' ? null : m));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const [mode, setMode] = useState<Mode>(null);
  const [radial, setRadial] = useState<Radial>(null);
  const [compass, setCompass] = useState(false); // 내 위치 방위 원
  const [sheet, setSheet] = useState<SheetState>(null);
  const [taskFocus, setTaskFocus] = useState<string | null>(null);
  const openTask = (id: string) => { setTaskFocus(id); setScreen('tasks'); };
  const [guide, setGuide] = useState<Guide>(null);
  const [trail, setTrail] = useState<{ key: string; label: string } | null>(null);
  const [history, setHistory] = useState<TrailPt[] | null>(null); // 경로추적 화면에서 고른 지난 궤적
  const [asideCollapsed, setAsideCollapsed] = useState(() => window.innerHeight > window.innerWidth);
  // 세로 모드에서 SITREP 패널을 기본(약 60%)보다 넓게 펼침(약 82%) — CONTACTS 목록을 시원하게 본다
  const [asideTall, setAsideTall] = useState(false);
  // 임무 화면의 탭 (다른 화면의 4단계 흐름 막대에서 '요청·보고' 탭으로 바로 이동)
  const [taskTab, setTaskTab] = useState<'tasks' | 'reports'>('tasks');
  // 임무 화면(② 임무 타임라인 허브)에서 연 화력(CFF)·9-Line 후송을 그 임무에 연결한다
  const [fireMission, setFireMission] = useState<{ id: string; title: string; targetId?: string; targetName?: string } | null>(null);
  const [medevacMission, setMedevacMission] = useState<{ id: string; title: string; targetId?: string; targetName?: string } | null>(null);

  const list = useMemo(() => Object.values(targets), [targets]);
  const own = list.find(isOwnShip);
  const selected = selectedId ? targets[selectedId] ?? null : null;
  const mySos = Object.values(objects).some(o => activeSos(o) && o.author_id === user.id);

  // 추정·유도의 기준: 단말 GPS 가 있으면 내 위치, 없으면 ATHENA 자함
  const reference: Reference | null = geo.fix
    ? { lat: geo.fix.lat, lon: geo.fix.lon, speed: (geo.fix.speed ?? 0) * 1.94384, heading: geo.fix.heading ?? 0, label: '내 위치' }
    : own ? { lat: own.latitude, lon: own.longitude, speed: own.speed ?? 0, heading: own.heading ?? 0, label: '자함' } : null;

  // ── 화력·유도: 아군 위치·통제구역·DEM 고도·오버레이·LOS ──
  const selfLL = reference ? { lat: reference.lat, lon: reference.lon } : null;
  const friendlies = useMemo<Friendly[]>(() => {
    const out: Friendly[] = [];
    if (geo.fix) out.push({ id: user.id, label: `내 위치 (${user.callsign || user.display_name})`, lat: geo.fix.lat, lon: geo.fix.lon });
    else if (own) out.push({ id: 'own', label: own.name || '자함', lat: own.latitude, lon: own.longitude });
    for (const p of Object.values(positions)) {
      if (p.user_id === user.id) continue;
      out.push({ id: p.user_id, label: p.callsign || p.display_name, lat: p.lat, lon: p.lon });
    }
    return out;
  }, [geo.fix, own, positions, user.id, user.callsign, user.display_name]);
  const fireZones = useMemo(() => zonesFromObjects(Object.values(objects).map(o => ({ id: o.id, kind: o.kind, data: o.data as Record<string, unknown> }))), [objects]);
  const elevLookup = useDemElevations(demSampler, fire ? [fire.origin, fire.target, fire.guide.launch, fire.guide.target] : []);
  const ekey = (p: { lat: number; lon: number } | null | undefined) => (p ? `${p.lat.toFixed(5)},${p.lon.toFixed(5)}` : '');
  const originM = fire ? elevLookup[ekey(fire.origin)] ?? null : null;
  const targetM = fire ? elevLookup[ekey(fire.target)] ?? null : null;
  const launchM = fire ? elevLookup[ekey(fire.guide.launch)] ?? null : null;
  const guideTargetM = fire ? elevLookup[ekey(fire.guide.target)] ?? null : null;
  const losFrom = fire?.los.from ?? null;
  const losTo = fire?.los.to ?? null;
  const losObsH = fire?.los.observerHeightM ?? 1.7;
  const losTgtH = fire?.los.targetHeightM ?? 2.0;
  const losActive = !!fire && fire.tab === 'los' && !!losFrom && !!losTo;
  const losKey = losActive && losFrom && losTo
    ? `${losFrom.lat.toFixed(5)},${losFrom.lon.toFixed(5)}>${losTo.lat.toFixed(5)},${losTo.lon.toFixed(5)}|${losObsH}|${losTgtH}` : '';
  const losCurrent = losActive && losState && losState.key === losKey ? losState : null;
  const losProfile = losCurrent?.profile ?? null;
  const firePicture = useMemo(() => (fire ? computeFirePicture(fire, {
    friendlies, zones: fireZones,
    elev: { originM, targetM, launchM, guideTargetM },
    mgrs: p => mgrs(p.lat, p.lon, 5),
    losSegments: fire.tab === 'los' && losProfile ? losProfile.segments : null,
    losFallback: fire.tab === 'los' && losProfile ? losProfile.fallback : false,
  }) : null), [fire, friendlies, fireZones, originM, targetM, launchM, guideTargetM, losProfile]);

  useEffect(() => {
    if (!losActive || !losFrom || !losTo) return;
    const key = `${losFrom.lat.toFixed(5)},${losFrom.lon.toFixed(5)}>${losTo.lat.toFixed(5)},${losTo.lon.toFixed(5)}|${losObsH}|${losTgtH}`;
    let alive = true;
    setLosState(prev => (prev && prev.key === key && prev.profile ? prev : { key, profile: null, loading: true }));
    sampleElevations(losFrom, losTo, demSampler, 48)
      .then(elevations => {
        if (!alive) return;
        const profile = analyzeLineOfSight({ from: losFrom, to: losTo, elevations, observerHeightM: losObsH, targetHeightM: losTgtH, segments: 48 });
        setLosState({ key, profile, loading: false });
      })
      .catch(() => {
        if (!alive) return;
        const profile = analyzeLineOfSight({ from: losFrom, to: losTo, elevations: new Array(49).fill(null), observerHeightM: losObsH, targetHeightM: losTgtH, segments: 48 });
        setLosState({ key, profile, loading: false });
      });
    return () => { alive = false; };
  }, [losActive, losFrom?.lat, losFrom?.lon, losTo?.lat, losTo?.lon, losObsH, losTgtH, demSampler]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!firePicture || !fireOpen) return;
    setFireOverlay(firePicture.overlay.features.length ? firePicture.overlay : null);
    setFireWarnings(firePicture.warnings);
  }, [firePicture, fireOpen]);

  const pointTarget = (pt: LngLat): TargetPoint => ({ lat: pt[1], lon: pt[0], label: `지점 ${mgrs(pt[1], pt[0], 4)}` });
  const fireTargetOf = (t: Target): TargetPoint => ({ lat: t.latitude, lon: t.longitude, label: targetLabel(t), targetId: t.id, speedKn: t.speed ?? 0, headingDeg: t.heading ?? undefined });
  const openFire = (tab: FireTab, target?: TargetPoint | null, patch?: Partial<FireState>, mission?: { id: string; title: string; targetId?: string; targetName?: string } | null) => {
    const base = makeFireState(tab, { self: selfLL, target: target ?? null });
    setFire({ ...base, ...patch });
    setFireMission(mission ?? null);
    setFireOpen(true);
    setMode(null);
    setScreen('map');
  };
  const centerTarget = (): TargetPoint | null => {
    const c = map.current?.center();
    return c ? pointTarget(c) : null;
  };
  /** 4단계 작전 흐름 막대에서 단계 화면으로 이동 */
  const goStep = (k: OpsStepKey) => {
    if (k === 'sitrep') { setScreen('map'); return; }
    if (k === 'mission') { setTaskTab('tasks'); setScreen('tasks'); return; }
    if (k === 'execute') { setTaskTab('reports'); setScreen('tasks'); return; }
    setScreen('status');
  };
  /** 임무 화면에서 연 요청의 임무·표적 문맥 (대상은 대상 목록에 없고 접촉 보고로만 있어도 좌표를 찾는다) */
  const missionCtx = (m?: { mission?: { id: string; title: string }; target?: Target | null }) => {
    if (!m?.mission?.id) return { mission: null, target: null as Target | null, point: null as { lat: number; lon: number } | null };
    const task = objects[m.mission.id];
    const tid = String(task?.data.target_id || m.target?.id || '');
    const t = m.target || (tid ? targets[tid] || null : null);
    const o = tid && !t ? objects[tid] : null;
    const g = o?.data.geom?.type === 'Point' ? o.data.geom.coordinates : null;
    const tn = t ? targetLabel(t) : task?.data.target_name ? String(task.data.target_name) : undefined;
    return {
      mission: { id: m.mission.id, title: m.mission.title, targetId: tid || undefined, targetName: tn },
      target: t,
      point: t ? { lat: t.latitude, lon: t.longitude } : g ? { lat: g[1], lon: g[0] } : null,
    };
  };
  const applyFirePick = (field: FirePickField, pt: LngLat) => {
    const picked = { lat: pt[1], lon: pt[0] };
    setFire(f => {
      if (!f) return f;
      const tgt: TargetPoint = { ...picked, label: `지점 ${mgrs(pt[1], pt[0], 4)}` };
      switch (field) {
        case 'origin': return { ...f, origin: picked };
        case 'target': return { ...f, target: tgt, guide: { ...f.guide, target: tgt }, los: { ...f.los, to: { ...picked } }, zone: { ...f.zone, center: { ...picked } } };
        case 'launch': return { ...f, guide: { ...f.guide, launch: picked } };
        case 'guide-target': return { ...f, guide: { ...f.guide, target: tgt } };
        case 'guide-wp': return { ...f, guide: { ...f.guide, waypoints: [...f.guide.waypoints, picked].slice(0, 12) } };
        case 'los-from': return { ...f, los: { ...f.los, from: picked } };
        case 'los-to': return { ...f, los: { ...f.los, to: picked } };
        case 'zone-center': return { ...f, zone: { ...f.zone, center: picked } };
      }
    });
  };

  // ── 야전키트 동작 (HLZ·Bloodhound·Geofence·9-Line MEDEVAC) ──
  const openFieldKit = (tab: FieldKitTab = 'hlz', opts: { point?: { lat: number; lon: number } | null; areaId?: string | null } = {}) => {
    setFieldKitTab(tab);
    if ('point' in opts) setHlzPoint(opts.point ?? null);
    if ('areaId' in opts) setFocusAreaId(opts.areaId ?? null);
    setFieldKitOpen(true);
    setMedevacOpen(false);
    setMode(null);
    setScreen('map');
  };
  const openMedevac = (pickup?: { lat: number; lon: number } | null, mission?: { id: string; title: string; targetId?: string; targetName?: string } | null) => {
    const pt = pickup ?? (geo.fix ? { lat: geo.fix.lat, lon: geo.fix.lon } : own ? { lat: own.latitude, lon: own.longitude } : null);
    setMedevac(makeMedevacState({ pickup: pt, radio: '' }));
    setMedevacMission(mission ?? null);
    setMedevacOpen(true);
    setFieldKitOpen(false);
    setMode(null);
    setScreen('map');
  };
  const shareHlz = (pt: { lat: number; lon: number }, a: HlzAssessment | null) => {
    const m = mgrs(pt.lat, pt.lon, 5);
    const data = hlzMarkerData(pt, { mgrs: m, assessment: a });
    tacPut.current?.('marker', data, { scope: 'all', label: data.label });
    toast(link.online ? `HLZ 마커 공유 · ${data.label}` : `통신 두절 · 보낼 함에 저장 (${data.label})`, link.online ? 'ok' : 'warn');
  };
  const toggleBloodhound = (kind: 'target' | 'pos' | null, id?: string) => {
    if (!kind || !id) { setBloodhound(null); return; }
    setBloodhound(prev => (prev && prev.kind === kind && prev.id === id ? null : { kind, id }));
  };
  const updateLocalGeofence = (next: Record<string, LocalGeofenceRule>) => {
    setLocalGeofence(next);
    try { localStorage.setItem(GEOFENCE_KEY, JSON.stringify(next)); } catch { /* 저장소를 쓸 수 없으면 이번 실행에만 적용 */ }
  };
  const setGeofenceMode = (id: string, mode: GeofenceMode | null) => updateLocalGeofence({ ...localGeofence, [id]: { ...(localGeofence[id] || {}), mode } });
  const setGeofenceSound = (id: string, sound: boolean) => updateLocalGeofence({ ...localGeofence, [id]: { ...(localGeofence[id] || {}), sound } });

  // ── 토큰 자동 갱신 ──
  // 장시간 임무 중 토큰이 만료되면 백그라운드 위치 보고가 끊기므로, 만료 전에 미리 새 토큰을 받는다.
  // 화면이 꺼진 앱에서는 WebView 네트워크가 묶이므로 네이티브 HTTP 로 받는다.
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const onSessionRef = useRef(onSession);
  onSessionRef.current = onSession;
  const renewAt = useRef(0); // 마지막 시도 시각 (실패해도 RENEW_RETRY_MS 동안은 다시 묻지 않는다)
  useEffect(() => {
    const check = () => {
      const s = sessionRef.current;
      const exp = tokenExpiry(s.token);
      const t = Date.now();
      if (exp === null || exp <= t || exp - t > RENEW_BEFORE_MS || t - renewAt.current < RENEW_RETRY_MS) return;
      renewAt.current = t;
      const fresh: Promise<Partial<SessionInfo>> = isNative && document.hidden
        ? postNative('/api/auth/refresh', s.token).then(r => {
          if (r.status !== 200 || !r.data || typeof r.data !== 'object') throw new Error(`HTTP ${r.status}`);
          return r.data as Partial<SessionInfo>;
        })
        : refreshToken(s.token);
      // 실패(통신 단절 등)는 다음 확인 때 다시 시도한다. 폐기된 토큰은 위치 보고의 401 이 로그아웃시킨다
      fresh.then(f => { if (sessionRef.current.token === s.token) onSessionRef.current({ ...sessionRef.current, ...f }); }).catch(() => {});
    };
    check();
    const id = setInterval(check, 60_000);
    document.addEventListener('visibilitychange', check);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', check); };
  }, []);

  // ── 내 위치 보고 (팀 공유 · ATHENA 에는 올리지 않는다) ──
  const lastPos = useRef(0);
  const meshThrottle = useRef(new PositionThrottle());
  const [lastSent, setLastSent] = useState<number | null>(null); // 경로추적 화면의 '마지막 전송' 표시
  const report = useCallback((force = false) => {
    if (!sharing || !geo.fix) return;
    const t = Date.now();
    const inMesh = link.mode !== 'lte';
    if (inMesh) {
      // 메시 모드: 이동 15초 / 정지 60초. force(SOS·부호 변경)는 즉시
      const thr = meshThrottle.current;
      if (!force && !thr.shouldSend(t, geo.fix.lat, geo.fix.lon, geo.fix.speed ?? null)) return;
      thr.markSent(t, geo.fix.lat, geo.fix.lon);
    } else if (!force && t - lastPos.current < POS_INTERVAL[link.profile]) return;
    const sent = sendPos({
      lat: geo.fix.lat, lon: geo.fix.lon, accuracy: geo.fix.accuracy, heading: geo.fix.heading, speed: geo.fix.speed, alt: geo.fix.alt,
      symbol: mySymbol, state: mySos ? 'sos' : null,
    });
    if (sent === true) { lastPos.current = t; setLastSent(t); }
    else if (sent instanceof Promise) {
      // 보내는 동안 중복 전송을 막고, 실패하면 다음 위치에서 바로 다시 보낸다
      lastPos.current = t;
      void sent.then(ok => { if (ok) setLastSent(t); else if (lastPos.current === t) lastPos.current = 0; });
    }
  }, [sharing, geo.fix, link.profile, link.mode, sendPos, mySymbol, mySos]);
  useEffect(() => { report(); }, [report]);
  useEffect(() => { report(true); }, [mySos, mySymbol, link.online]); // eslint-disable-line react-hooks/exhaustive-deps
  // 게이트웨이에 다시 붙거나 LTE 모드로 복귀하면 보낼 함을 바로 비운다 (meshSent 항목도 같은 ID 로 멱등 재PUT)
  useEffect(() => { if (link.online || link.mode === 'lte') outbox.flush(); }, [link.online, link.mode]); // eslint-disable-line react-hooks/exhaustive-deps
  // 메시 ACK 재전송을 모두 소진한 항목은 outbox 에 meshFailed 로 표시 (LTE 복귀 시 PUT)
  useEffect(() => {
    meshService.setAckFailedHandler((entry) => {
      void outbox.patch(entry.key, { meshFailed: true, error: '메시 ACK 없음 — LTE 복귀 시 재전송' });
    });
    return () => meshService.setAckFailedHandler(null);
  }, [outbox.patch]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const hb = link.mode === 'lte' ? POS_HEARTBEAT_MS : MESH_HB_MS;
    const id = window.setInterval(() => report(link.mode === 'lte'), hb);
    return () => window.clearInterval(id);
  }, [report, link.mode]);

  const envRes = useGateway<Environment>('/api/weather', session.token, link.profile, 60_000);
  // ATHENA 표적 부호 정의(사용자 정의 포함) — 지도·목록 심볼을 ATHENA 와 같게 그린다
  const symRes = useGateway<{ symbols: SymbolDef[] }>('/api/athena/symbols', session.token, link.profile, 300_000);
  const [symbolsVersion, setSymbolsVersion] = useState(0);
  useEffect(() => {
    if (!symRes.data?.symbols?.length) return;
    setSymbols(symRes.data.symbols);
    setSymbolsVersion(v => v + 1);
  }, [symRes.data]);
  const wx = envRes.data ? (envRes.data.points.find(pt => pt.kind === 'own') || envRes.data.points[0])?.env ?? null : null;

  // 아테나 모바일 전술 반경: 내 위치 기준 반경 20km (약 10.8 NM) 이내 적군·아군 정보 필터링 (ATHENA 화면 기준과 맞춤)
  const TACTICAL_RADIUS_KM = 20;
  const TACTICAL_RADIUS_NM = TACTICAL_RADIUS_KM / 1.852;

  const tacticalList = useMemo(() => {
    const all = Object.values(targets);
    // 관리자 대시보드 상황도는 반경으로 거르지 않고 전부 (단말은 내 위치 반경 안만)
    if (!reference || EMBED_ADMIN) return all;
    return all.filter(t => {
      if (isOwnShip(t)) return true; // 자함은 항상 포함
      const d = distanceNm(reference.lat, reference.lon, t.latitude, t.longitude);
      return d <= TACTICAL_RADIUS_NM;
    });
  }, [targets, reference, TACTICAL_RADIUS_NM]);

  // 상황 요약·위협 추정에 쓰는 목록: ATHENA 표적 + 지도에 만든 접촉 보고.
  // 접촉 보고는 ATHENA 표적이 아니라 공유 객체라서, 따로 넣지 않으면 지도에는 보이는데 목록에는 없다.
  const summaryList = useMemo(() => {
    const ids = new Set(tacticalList.map(t => t.id));
    const contacts: Target[] = Object.values(objects)
      .filter(o => o.kind === 'contact' && o.data.geom?.type === 'Point' && !ids.has(o.id))
      .map(o => {
        const [lon, lat] = o.data.geom!.coordinates as [number, number];
        return {
          id: o.id, tn: o.data.tn ? String(o.data.tn) : undefined, name: madeTargetName(o), status: String(o.data.affiliation || 'unidentified'),
          symbol: o.data.symbol ? String(o.data.symbol) : undefined, type: 'ship',
          latitude: lat, longitude: lon, speed: contactMotion(o.data)?.kn ?? 0, heading: contactMotion(o.data)?.heading,
          source_type: 'contact', last_update: o.updated_at || o.created_at,
        };
      });
    return [...tacticalList, ...contacts];
  }, [tacticalList, objects]);

  // ── 야전키트: HLZ 경사도 · Bloodhound 추적 · Geofence 경계 · 9-Line MEDEVAC ──
  const hlzQueryPoint = medevacOpen ? medevac?.pickup ?? null : (fieldKitOpen && fieldKitTab === 'hlz' ? hlzPoint : null);
  const hlzKey = hlzQueryPoint ? `${hlzQueryPoint.lat.toFixed(5)},${hlzQueryPoint.lon.toFixed(5)}` : '';
  useEffect(() => {
    if (!hlzQueryPoint || !hlzKey) return;
    let alive = true;
    const q = hlzQueryPoint;
    setHlzState(prev => (prev && prev.key === hlzKey && prev.assessment ? prev : { key: hlzKey, loading: true, assessment: null }));
    sampleHlz(q, demSampler)
      .then(a => { if (alive) setHlzState({ key: hlzKey, loading: false, assessment: a }); })
      .catch(() => { if (alive) setHlzState({ key: hlzKey, loading: false, assessment: analyzeHlzElevations(q, new Array(13).fill(null)) }); });
    return () => { alive = false; };
  }, [hlzKey, demSampler]); // eslint-disable-line react-hooks/exhaustive-deps
  const hlzCurrent = hlzState && hlzKey && hlzState.key === hlzKey ? hlzState : null;
  const hlzAssessment = hlzCurrent?.assessment ?? null;
  const hlzLoading = !!hlzKey && (!hlzCurrent || hlzCurrent.loading);

  const bhDest = (() => {
    if (!bloodhound) return null;
    if (bloodhound.kind === 'target') {
      const t = targets[bloodhound.id];
      if (!t) return null;
      return { lat: t.latitude, lon: t.longitude, label: targetLabel(t), speedKn: t.speed ?? 0, headingDeg: t.heading ?? null };
    }
    const pos = positions[bloodhound.id];
    if (!pos) return null;
    return { lat: pos.lat, lon: pos.lon, label: pos.callsign || pos.display_name, speedKn: (pos.speed ?? 0) * 1.94384, headingDeg: pos.heading ?? null };
  })();
  const selfLat = selfLL?.lat ?? null, selfLon = selfLL?.lon ?? null;
  const selfSpeedKn = reference?.speed ?? 0, selfHeadingDeg = reference?.heading ?? null;
  const bloodhoundInfo = useMemo(() => (
    selfLat != null && selfLon != null && bhDest
      ? computeBloodhound({ lat: selfLat, lon: selfLon }, { lat: bhDest.lat, lon: bhDest.lon }, {
        targetSpeedKn: bhDest.speedKn, targetHeadingDeg: bhDest.headingDeg, selfSpeedKn, selfHeadingDeg,
      })
      : null
  ), [selfLat, selfLon, bhDest?.lat, bhDest?.lon, bhDest?.speedKn, bhDest?.headingDeg, selfSpeedKn, selfHeadingDeg]); // eslint-disable-line react-hooks/exhaustive-deps

  const geofenceRules = useMemo<GeofenceRule[]>(() => buildGeofenceRules(
    Object.values(objects).map(o => ({ id: o.id, kind: o.kind, data: o.data as Record<string, unknown> })),
    localGeofence,
  ), [objects, localGeofence]);
  const geofenceTracks = useMemo<GeofenceTrack[]>(() => {
    const out: GeofenceTrack[] = [];
    for (const t of summaryList) {
      if (isOwnShip(t)) continue;
      if (!['enemy', 'unidentified', 'danger'].includes(String(t.status || 'unidentified'))) continue;
      out.push({ key: `t:${t.id}`, label: targetLabel(t), lat: t.latitude, lon: t.longitude, group: 'enemy' });
    }
    for (const f of friendlies) {
      if (!Number.isFinite(f.lat) || !Number.isFinite(f.lon)) continue;
      out.push({ key: `f:${f.id || `${f.label || 'f'}:${f.lat.toFixed(3)},${f.lon.toFixed(3)}`}`, label: f.label || '아군', lat: f.lat, lon: f.lon, group: 'friendly' });
    }
    return out;
  }, [summaryList, friendlies]);

  // 규칙·표적/팀원 좌표가 바뀔 때만 상태 전이를 판정한다 (중복 경보 방지)
  useEffect(() => {
    if (!geofenceRules.length) { geofencePrev.current = {}; return; }
    const res = evaluateGeofences(geofenceRules, geofenceTracks, geofencePrev.current, Date.now());
    geofencePrev.current = res.next;
    if (!res.events.length) return;
    setGeofenceEvents(prev => [...res.events, ...prev].slice(0, 8));
    setGeofenceAlarmRules(prev => { const n = { ...prev }; for (const e of res.events) n[e.ruleId] = e.at; return n; });
    for (const e of res.events) {
      toast(e.message, e.transition === 'enter' ? 'bad' : 'warn', 7000);
      if (e.sound) playGeofenceBeep(e.mode);
    }
  }, [geofenceRules, geofenceTracks]); // eslint-disable-line react-hooks/exhaustive-deps

  const geofenceAlertSig = Object.entries(geofenceAlarmRules)
    .filter(([, at]) => now - at < 60_000).map(([id]) => id).sort().join(',');
  const fieldOverlay = useMemo<FieldOverlay | null>(() => {
    const features: FieldOverlayFeature[] = [];
    if (selfLat != null && selfLon != null && bhDest && bloodhoundInfo) {
      features.push(...bloodhoundOverlay({ lat: selfLat, lon: selfLon }, { lat: bhDest.lat, lon: bhDest.lon }, bloodhoundInfo));
    }
    if (hlzAssessment && hlzQueryPoint && (fieldKitOpen || medevacOpen)) features.push(...hlzOverlayFeatures(hlzAssessment));
    features.push(...geofenceOverlayFeatures(geofenceRules, geofenceAlertSig ? geofenceAlertSig.split(',') : []));
    return features.length ? { features } : null;
  }, [selfLat, selfLon, bhDest?.lat, bhDest?.lon, bloodhoundInfo, hlzAssessment, hlzQueryPoint, fieldKitOpen, medevacOpen, geofenceRules, geofenceAlertSig]); // eslint-disable-line react-hooks/exhaustive-deps

  // 전술 반경 작전구역(AO) 링: 20km
  const tacticalAo = useMemo(() => {
    if (session.ao) return session.ao;
    if (reference) return { lat: reference.lat, lon: reference.lon, radius_nm: TACTICAL_RADIUS_NM, from_unit: `반경 ${TACTICAL_RADIUS_KM}km` };
    return null;
  }, [session.ao, reference, TACTICAL_RADIUS_NM]);

  // 처음 시작 시: 전체 대한민국 지도가 아니라 내 위치(또는 자함/작전구역) 기준 반경 20km 영역에 맞춰 지도 표시
  const centered = useRef(false);
  useEffect(() => {
    if (centered.current) return;
    const ref = reference || (session.ao ? { lat: session.ao.lat, lon: session.ao.lon } : null) || (own ? { lat: own.latitude, lon: own.longitude } : null);
    if (!ref) return;

    // 반경 20km 범위에 맞춰 뷰포트 맞춤 (1도 위도 ≈ 111km)
    const R_KM = 20;
    const dLat = R_KM / 111.0;
    const dLon = R_KM / (111.0 * Math.cos((ref.lat * Math.PI) / 180));
    const boxPts: [number, number][] = [
      [ref.lon - dLon, ref.lat - dLat],
      [ref.lon + dLon, ref.lat + dLat],
    ];
    map.current?.fitPoints(boxPts);
    centered.current = true;
  }, [reference, session.ao, own]);

  // 추적 고정: 대상이 움직이면 지도도 따라간다
  const followPt: LngLat | null = follow?.kind === 'target' && targets[follow.id] ? [targets[follow.id].longitude, targets[follow.id].latitude]
    : follow?.kind === 'pos' && positions[follow.id] ? [positions[follow.id].lon, positions[follow.id].lat]
      : follow?.kind === 'me' && geo.fix ? [geo.fix.lon, geo.fix.lat] : null;
  useEffect(() => {
    if (followPt) map.current?.easeTo(followPt[0], followPt[1]);
  }, [followPt?.[0], followPt?.[1]]); // eslint-disable-line react-hooks/exhaustive-deps

  const flyTo = (lon: number, lat: number, zoom?: number) => {
    setScreen('map');
    map.current?.flyTo(lon, lat, zoom ?? Math.max(view.zoom, 11));
  };
  /** 표적으로 확대 이동하고 원이 퍼지는 효과로 위치를 알린다.
   *  at: 목록이 알던 마지막 위치 — 표적이 사라졌거나(ATHENA 목록에서 빠짐·삭제) 위치가 없을 때 쓴다. */
  const showTarget = (id: string, at?: [number, number]) => {
    setAsideCollapsed(false);
    const t = targets[id];
    setSelectedId(t ? id : null);
    const g = objects[id]?.data.geom;
    const c = t ? [t.longitude, t.latitude] : g ? geomCenter(g) : at;
    if (!c) return;
    flyTo(c[0], c[1], Math.max(view.zoom, 13));
    map.current?.ping(c[0], c[1]);
  };
  const focusObject = (id: string) => {
    const g = objects[id]?.data.geom;
    // 요청·보고 등 상세 시트의 '지도에서 보기': 위협 표적과 같게 확대 이동 + 원 퍼짐
    if (g) { const c = geomCenter(g); flyTo(c[0], c[1], Math.max(view.zoom, 13)); map.current?.ping(c[0], c[1]); }
  };
  const showPosition = (uid: string) => {
    const p = positions[uid];
    if (p) { flyTo(p.lon, p.lat, Math.max(view.zoom, 13)); setFollow({ kind: 'pos', id: uid }); }
  };
  const locateMe = () => {
    if (geo.fix) { setFollow({ kind: 'me' }); flyTo(geo.fix.lon, geo.fix.lat, Math.max(view.zoom, 13)); }
    else if (own) flyTo(own.longitude, own.latitude, 10);
    else toast(geo.error || 'GPS 위치를 잡는 중입니다', 'warn');
  };
  const myLngLat = (): LngLat | null => (geo.fix ? [geo.fix.lon, geo.fix.lat] : null);

  // ── 공유 조작 ──
  const openDraft = (kind: DraftKind, at: LngLat, data?: Draft['data']) =>
    setSheet({ type: 'object', draft: { kind, geom: { type: 'Point', coordinates: at }, data } });
  const shareText = (text: string, at?: LngLat) => {
    const msg = { channel: 'all', text, ...(at ? { geom: { type: 'Point' as const, coordinates: at } } : {}) };
    // TacProvider 밖이라 직접 만든다 (교신망 전체 공유)
    tacPut.current?.('msg', msg, { label: '교신 · 전체망' });
    toast(link.online ? '전체망에 공유' : '통신 두절 · 보낼 함에 저장', link.online ? 'ok' : 'warn');
  };
  const tacPut = useRef<Tac['put'] | null>(null);

  const targetSummary = (t: Target) => {
    const st = statusOf(t);
    return `[표적] ${targetLabel(t)} ${st.ko} ${TYPE_KO[t.type || ''] || ''} · ${mgrs(t.latitude, t.longitude)} · ${pad3(t.heading ?? 0)}° ${Math.round(t.speed ?? 0)}kn`;
  };
  const reportAtTarget = (t: Target) => openDraft('contact', [t.longitude, t.latitude], {
    label: targetLabel(t), note: `ATHENA 표적 ${t.id} 관측`, affiliation: t.status === 'danger' ? 'enemy' : t.status || 'unidentified',
    symbol: t.symbol || t.type || 'ship',
  });

  // ── 이동궤적 (지나온 길) — 원형 메뉴 '경로'(앞으로 갈 길 안내)와 헷갈리지 않게 '이동궤적' 으로 부른다 ──
  const teamPositions = useMemo(() => Object.values(positions).filter(p => p.user_id !== user.id), [positions, user.id]);
  const trails = useTrails(session.token, geo.fix, list, teamPositions);
  const trailPts = useMemo(() => (trail ? trails.get(trail.key).slice() : null), [trail, trails]);
  const toggleTrail = (key: string, label: string) => {
    if (trail?.key === key) return setTrail(null);
    setTrail({ key, label });
    if (trails.get(key).length < 2) toast(`${label}: 아직 기록된 이동궤적이 없습니다. 이동하면 여기부터 그려집니다`, 'info', 5000);
  };
  const trailItem = (key: string, label: string, text = '이동궤적'): RadialItem => ({
    key: 'trail', label: trail?.key === key ? '이동궤적 끄기' : text, icon: I.trail, onSelect: () => toggleTrail(key, label),
  });

  // ── 원형 메뉴 ──
  // ── 원형 메뉴 '경로': 내 위치에서 직선 · 도보 · 차량. 메뉴를 열면 바로 계산을 시작해 거리·시간을 항목 이름에 채운다 ──
  const routeLabels = (res: RouteResponse | null, failed: string | null) => (m: 'walk' | 'drive') => {
    const ko = m === 'walk' ? '도보 경로' : '차량 경로';
    if (!reference) return `${ko} · 내 위치 없음`;
    if (failed) return `${ko} · 계산 실패`;
    if (!res) return `${ko} · 계산 중…`;
    const r = res.routes[m];
    return r ? `${ko} · ${fmtM(r.dist + r.offStart + r.offEnd)} · ${fmtT(r.time)}` : `${ko} · 경로 없음`;
  };
  const routeItem = (g: NonNullable<Guide>, to: LngLat, label = (m: 'walk' | 'drive') => routeLabels(null, null)(m)): RadialItem => {
    const go = (m: NavMode) => { setNavMode(m); setGuide(g); setScreen('map'); };
    const straight = reference ? distanceNm(reference.lat, reference.lon, to[1], to[0]) * 1852 : null;
    return {
      key: 'route', label: '경로', icon: I.route, children: [
        { key: 'line', label: straight != null ? `직선 유도선 · ${fmtM(straight)} · ${pad3(bearingDeg(reference!.lat, reference!.lon, to[1], to[0]))}°` : '직선 유도선', icon: I.guide, onSelect: () => go('line') },
        { key: 'walk', label: label('walk'), icon: I.walk, onSelect: () => go('walk') },
        { key: 'drive', label: label('drive'), icon: I.car, onSelect: () => go('drive') },
      ],
    };
  };
  /** 메뉴를 열고 도보·차량 경로를 미리 계산해, 끝나면 열린 메뉴의 '경로' 항목 이름을 바꾼다 (같은 메뉴가 열려 있을 때만) */
  const openWithRoute = (menu: NonNullable<Radial>, g: NonNullable<Guide>, to: LngLat) => {
    const key = `${to[0].toFixed(5)},${to[1].toFixed(5)}:${Date.now()}`;
    const patch = (label: (m: 'walk' | 'drive') => string) => (r: Radial) =>
      r && r.routeKey === key ? { ...r, items: r.items.map(it => (it.key === 'route' ? routeItem(g, to, label) : it)) } : r;
    // MeshCore 프로파일이거나 60km 넘게 멀면 미리 계산하지 않는다 (타일 데이터 절약) — 고르면 그때 계산한다
    const far = reference ? distanceNm(reference.lat, reference.lon, to[1], to[0]) * 1.852 > 60 : true;
    const skip = !reference || link.profile === 'sat' || far;
    const plain = (m: 'walk' | 'drive') => (!reference ? routeLabels(null, null)(m) : m === 'walk' ? '도보 경로' : '차량 경로');
    setRadial({ ...menu, routeKey: key, items: menu.items.map(it => (it.key === 'route' ? routeItem(g, to, skip ? plain : undefined) : it)) });
    if (skip || !reference) return;
    requestRoute(session.token, [reference.lon, reference.lat], to, ['walk', 'drive'])
      .then(res => setRadial(patch(routeLabels(res, null))))
      .catch(e => setRadial(patch(routeLabels(null, e instanceof Error ? e.message : String(e)))));
  };

  const pointMenu = (at: ScreenPt, pt: LngLat, armed: boolean) => openWithRoute({
    x: at.x, y: at.y, armed, title: '지점 메뉴', subtitle: `MGRS ${mgrs(pt[1], pt[0], 4)}`,
    items: [
      { key: 'marker', label: '마커', icon: I.marker, onSelect: () => openDraft('marker', pt),
        children: MARKERS.map(m => ({ key: m.id, label: m.ko, icon: markerIcon(m.id), onSelect: () => openDraft('marker', pt, { icon: m.id }) })) },
      { key: 'contact', label: '접촉 보고', icon: I.contact, tone: 'danger', onSelect: () => openDraft('contact', pt) },
      { key: 'request', label: '요청', icon: I.request, tone: 'warn', onSelect: () => setSheet({ type: 'request', at: pt, initial: 'isr' }),
        children: [
          { key: 'medevac', label: '후송', icon: I.med, tone: 'danger', onSelect: () => setSheet({ type: 'request', at: pt, initial: 'medevac' }) },
          { key: 'isr', label: '정찰', icon: I.isr, onSelect: () => setSheet({ type: 'request', at: pt, initial: 'isr' }) },
          { key: 'fires', label: '화력', icon: I.fires, onSelect: () => setSheet({ type: 'request', at: pt, initial: 'fires' }) },
          { key: 'qrf', label: '증원', icon: I.plus, onSelect: () => setSheet({ type: 'request', at: pt, initial: 'qrf' }) },
          { key: 'cas', label: '근접항공', icon: I.guide, onSelect: () => setSheet({ type: 'request', at: pt, initial: 'cas' }) },
          { key: 'resupply', label: '재보급', icon: I.detail, onSelect: () => setSheet({ type: 'request', at: pt, initial: 'resupply' }) },
        ] },
      { key: 'medevac9', label: '9-Line 의무후송', icon: I.med, tone: 'danger', onSelect: () => openMedevac({ lat: pt[1], lon: pt[0] }) },
      { key: 'hlz', label: 'HLZ 경사도 판정', icon: I.circle, onSelect: () => { openFieldKit('hlz', { point: { lat: pt[1], lon: pt[0] } }); map.current?.flyTo(pt[0], pt[1], 15); } },
      { key: 'fire', label: '화력·유도', icon: I.fires, tone: 'warn', children: [
        { key: 'cff', label: '화력요청(CFF) · 탄착', icon: I.fires, onSelect: () => openFire('cff', pointTarget(pt)) },
        { key: 'shift', label: '수정사격 (Shift)', icon: I.measure, onSelect: () => openFire('shift', pointTarget(pt)) },
        { key: 'guide', label: '미사일 유도 (IP·Lead)', icon: I.guide, onSelect: () => openFire('guide', pointTarget(pt)) },
        { key: 'los', label: '가시선(LOS) 분석', icon: I.isr, onSelect: () => openFire('los', pointTarget(pt)) },
        { key: 'nfa', label: 'NFA 사격금지구역', icon: I.area, tone: 'danger', onSelect: () => openFire('zone', pointTarget(pt), { zone: { type: 'nfa', center: { lat: pt[1], lon: pt[0] }, radiusM: 500, label: '' } }) },
        { key: 'rfa', label: 'RFA 화력제한구역', icon: I.area, onSelect: () => openFire('zone', pointTarget(pt), { zone: { type: 'rfa', center: { lat: pt[1], lon: pt[0] }, radiusM: 500, label: '' } }) },
      ] },
      routeItem({ kind: 'point', at: pt, label: `지점 ${mgrs(pt[1], pt[0], 4)}` }, pt),
      { key: 'measure', label: '측정', icon: I.measure, onSelect: () => { setMeasuring(true); setMeasure([pt]); } },
      { key: 'area', label: '구역', icon: I.area, children: [
        { key: 'poly', label: '다각형 구역', icon: I.area, onSelect: () => setMode({ type: 'draw', kind: 'area', pts: [pt] }) },
        { key: 'circle', label: '원형 구역 (누른 곳이 중심)', icon: I.circle, onSelect: () => setMode({ type: 'draw', kind: 'circle', pts: [pt] }) },
      ] },
      { key: 'line', label: '선', icon: I.line, onSelect: () => setMode({ type: 'draw', kind: 'line', pts: [pt] }) },
      { key: 'uav', label: '드론 정찰', icon: I.uav, onSelect: () => setMode({ type: 'uav', pts: [pt] }) },
      trailItem('me', '내 위치', '내 이동궤적'),
      { key: 'share', label: '좌표 공유', icon: I.share, onSelect: () => {
        const text = `📍 MGRS ${mgrs(pt[1], pt[0], 5)}`;
        navigator.clipboard?.writeText(text).catch(() => {});
        shareText(text, pt);
      } },
    ],
  }, { kind: 'point', at: pt, label: `지점 ${mgrs(pt[1], pt[0], 4)}` }, pt);

  const targetMenu = (t: Target, at: ScreenPt) => {
    const linkedObj = objects[t.id] || Object.values(objects).find(o => isTargetReport(o, t));
    openWithRoute({
      x: at.x, y: at.y, armed: false, title: targetLabel(t), subtitle: `${statusOf(t).ko} ${TYPE_KO[t.type || ''] || ''} · ${Math.round(t.speed ?? 0)}kn`,
      items: [
        { key: 'detail', label: '상세', icon: I.detail, onSelect: () => setAsideCollapsed(false) },
        { key: 'fire', label: '화력·유도', icon: I.fires, onSelect: () => openFire('cff', fireTargetOf(t)) },
        { key: 'lock', label: follow?.kind === 'target' && follow.id === t.id ? '고정 해제' : '추적 고정', icon: I.lock,
          onSelect: () => setFollow(f => (f?.kind === 'target' && f.id === t.id ? null : { kind: 'target', id: t.id })) },
        { key: 'bloodhound', label: bloodhound?.kind === 'target' && bloodhound.id === t.id ? 'Bloodhound 해제' : 'Bloodhound 추적', icon: I.guide,
          onSelect: () => toggleBloodhound('target', t.id) },
        routeItem({ kind: 'target', id: t.id }, [t.longitude, t.latitude]),
        trailItem(`t:${t.id}`, targetLabel(t)),
        trailItem('me', '내 위치', '내 이동궤적'),
        ...(!isOwnShip(t) ? [{
          key: 'del', label: '삭제', icon: I.del, tone: 'danger' as const,
          onSelect: () => {
            const delId = linkedObj ? linkedObj.id : t.id;
            if (window.confirm(`'${t.name || targetLabel(t)}' 표적을 삭제하시겠습니까?`)) {
              outbox.enqueue({ key: `obj:${delId}`, method: 'DELETE', path: `/api/objects/${encodeURIComponent(delId)}`, label: '표적 삭제' });
              applyLocal({ id: delId, deleted: true });
              toast('표적이 삭제되었습니다', 'ok');
            }
          }
        }] : []),
      ],
    }, { kind: 'target', id: t.id }, [t.longitude, t.latitude]);
  };

  const objectMenu = (o: SharedObject, at: ScreenPt) => {
    const label = o.data.label || (o.kind === 'contact' ? '접촉 보고' : o.kind === 'marker' ? '마커' : '표적');
    const oc = o.data.geom ? geomCenter(o.data.geom) as LngLat : null;
    const open = (menu: NonNullable<Radial>) => (oc ? openWithRoute(menu, { kind: 'obj', id: o.id }, oc) : setRadial(menu));
    open({
      x: at.x, y: at.y, armed: false, title: label, subtitle: `${o.callsign || o.author_name} · ${hhmm(o.created_at)}`,
      items: [
        { key: 'detail', label: '상세', icon: I.detail, onSelect: () => setSheet({ type: 'detail', id: o.id }) },
        // 수정: 만든 사람·지휘자·관리자 (권한은 서버가 다시 확인한다)
        ...(['marker', 'contact', 'line', 'area'].includes(o.kind) && o.data.geom && (o.author_id === user.id || user.role !== 'member') ? [{
          key: 'edit', label: '수정', icon: I.edit,
          onSelect: () => setSheet({ type: 'object', draft: { kind: o.kind as DraftKind, geom: o.data.geom!, id: o.id, data: o.data, scope: o.scope } }),
        }] : []),
        ...(oc ? [routeItem({ kind: 'obj', id: o.id }, oc)] : []),
        ...(o.kind === 'area' && shapeFromAreaObject({ id: o.id, kind: o.kind, data: o.data as Record<string, unknown> })
          ? [{ key: 'geofence', label: '경계 감시 설정', icon: I.area, tone: 'warn' as const, onSelect: () => openFieldKit('geofence', { areaId: o.id }) }] : []),
        {
          key: 'del', label: '삭제', icon: I.del, tone: 'danger',
          onSelect: () => {
            if (window.confirm('이 표적을 삭제하시겠습니까?')) {
              outbox.enqueue({ key: `obj:${o.id}`, method: 'DELETE', path: `/api/objects/${encodeURIComponent(o.id)}`, label: '표적 삭제' });
              applyLocal({ id: o.id, deleted: true });
              toast('표적이 삭제되었습니다', 'ok');
            }
          }
        },
      ]
    });
  };

  const positionMenu = (uid: string, at: ScreenPt) => {
    const p = positions[uid];
    if (!p) return;
    openWithRoute({
      x: at.x, y: at.y, armed: false, title: p.callsign || p.display_name, subtitle: `팀원 · ${age(p.t, Date.now())} 전 보고`,
      items: [
        { key: 'msg', label: '교신', icon: I.msg, onSelect: () => setScreen('radio') },
        routeItem({ kind: 'pos', id: uid }, [p.lon, p.lat]),
        { key: 'lock', label: '지도 고정', icon: I.lock, onSelect: () => setFollow({ kind: 'pos', id: uid }) },
        { key: 'bloodhound', label: bloodhound?.kind === 'pos' && bloodhound.id === uid ? 'Bloodhound 해제' : 'Bloodhound 추적', icon: I.guide, onSelect: () => toggleBloodhound('pos', uid) },
        trailItem(`p:${uid}`, p.callsign || p.display_name),
        { key: 'info', label: '위치 정보', icon: I.info, onSelect: () => toast(`${p.callsign || p.display_name} · MGRS ${mgrs(p.lat, p.lon, 5)} · ${age(p.t, Date.now())} 전 보고${p.accuracy ? ` · ±${p.accuracy}m` : ''}`, 'info', 6000) },
        { key: 'medevac', label: '후송 요청', icon: I.med, tone: 'danger', onSelect: () => setSheet({ type: 'request', at: [p.lon, p.lat], initial: 'medevac' }) },
      ],
    }, { kind: 'pos', id: uid }, [p.lon, p.lat]);
  };

  const meMenu = (at: ScreenPt) => {
    const f = geo.fix;
    if (!f) return;
    const name = user.callsign || user.display_name;
    const info = [`${name}${user.tn ? ` · TN ${user.tn}` : ''}`, `MGRS ${mgrs(f.lat, f.lon, 5)}`, `±${Math.round(f.accuracy)}m`,
      ...(f.heading != null ? [`${pad3(f.heading)}°`] : []), ...(f.speed != null ? [`${(f.speed * 1.943844).toFixed(1)}kn`] : []),
      sharing ? '위치 공유 중' : '위치 공유 꺼짐'].join(' · ');
    setRadial({
      x: at.x, y: at.y, armed: false, title: `${name}${user.tn ? ` · ${user.tn}` : ''}`, subtitle: `내 위치 · ±${Math.round(f.accuracy)}m`,
      items: [
        { key: 'info', label: '상세', icon: I.info, onSelect: () => toast(info, 'info', 8000) },
        { key: 'lock', label: follow?.kind === 'me' ? '고정 해제' : '지도 고정', icon: I.lock, onSelect: () => setFollow(v => (v?.kind === 'me' ? null : { kind: 'me' })) },
        { key: 'compass', label: compass ? '나침반 끄기' : '나침반', icon: I.compass, onSelect: () => {
          if (compass) { setCompass(false); return; }
          // iOS 방위 센서 권한은 누른 순간에만 요청할 수 있다. 거부돼도 눈금 원은 보이고 바늘은 GPS 진행 방위로 대신한다
          askCompass();
          setCompass(true);
        } },
        trailItem('me', '내 위치', '내 이동궤적'),
        { key: 'share', label: '좌표 공유', icon: I.share, onSelect: () => {
          const text = `📍 ${name} MGRS ${mgrs(f.lat, f.lon, 5)}`;
          navigator.clipboard?.writeText(text).catch(() => {});
          shareText(text, [f.lon, f.lat]);
        } },
      ],
    });
  };

  const onPick = (pt: LngLat) => {
    if (!mode) return;
    if (mode.type === 'fire-pick') { applyFirePick(mode.field, pt); setMode(null); setFireOpen(true); return; }
    if (mode.type === 'hlz-pick') {
      setHlzPoint({ lat: pt[1], lon: pt[0] });
      map.current?.flyTo(pt[0], pt[1], 15); // 반경 50m 원이 보이는 축적으로
      setMode(null); setFieldKitTab('hlz'); setFieldKitOpen(true); return;
    }
    if (mode.type === 'medevac-pick') {
      const pickup = { lat: pt[1], lon: pt[0] };
      setMedevac(m => (m ? { ...m, pickup } : makeMedevacState({ pickup, radio: '' })));
      map.current?.flyTo(pt[0], pt[1], Math.max(view.zoom, 14));
      setMode(null); setMedevacOpen(true); return;
    }
    if (mode.type === 'relocate') {
      // 재관측: 양식 없이 확인만 받고 바로 옮긴다 (양식이 뜨면 새 접촉 보고 작성으로 오해한다).
      // 취소하면 모드를 유지해 다른 곳을 다시 찍을 수 있다. 내용(인원·활동 등)은 '현황 업데이트'로 고친다.
      const o = objects[mode.id];
      if (!o?.data.geom || !tacPut.current) { setMode(null); return; }
      const draft = relocateDraft(o, pt);
      const mv = contactMotion(draft.data!);
      const tn = o.data.tn ? String(o.data.tn) : '표적';
      if (!window.confirm(`${tn} 표적을 이 위치로 옮길까요?\n이전 위치는 지나온 경로로 남습니다.${mv ? `\n추정 이동: ${mv.text}` : ''}`)) return;
      setMode(null);
      tacPut.current('contact', draft.data!, { id: o.id, scope: o.scope });
      map.current?.ping(pt[0], pt[1]);
      toast(`${tn} 위치 갱신${mv ? ` · ${mv.text}` : ''}`, 'ok');
      return;
    }
    if (mode.type === 'uav') { setMode({ ...mode, pts: [...mode.pts, pt] }); return; }
    if (mode.type === 'place') {
      setMode(null);
      if (mode.kind === 'request') setSheet({ type: 'request', at: pt });
      else openDraft(mode.kind, pt);
    } else if (mode.kind === 'circle') {
      setMode({ ...mode, pts: [mode.pts[0], pt] }); // 원형: 중심은 그대로, 누를 때마다 반경을 다시 정한다
    } else {
      setMode({ ...mode, pts: [...mode.pts, pt] });
    }
  };
  const finishDraw = () => {
    if (mode?.type !== 'draw') return;
    if (mode.kind === 'circle') {
      if (mode.pts.length < 2) { toast('지도를 눌러 반경을 정하세요', 'warn'); return; }
      const c = mode.pts[0], r = Math.round(metersBetween(c, mode.pts[1]));
      if (r < 1) { toast('반경이 너무 작습니다', 'warn'); return; }
      setSheet({ type: 'object', draft: { kind: 'area', geom: { type: 'Polygon', coordinates: [circlePolygon(c, r)] }, data: { circle: { c, r } } } });
      setMode(null);
      return;
    }
    const need = mode.kind === 'line' ? 2 : 3;
    if (mode.pts.length < need) { toast(`점을 ${need}개 이상 찍으세요`, 'warn'); return; }
    setSheet({ type: 'object', draft: {
      kind: mode.kind,
      geom: mode.kind === 'line' ? { type: 'LineString', coordinates: mode.pts } : { type: 'Polygon', coordinates: [[...mode.pts, mode.pts[0]]] },
    } });
    setMode(null);
  };

  // 드론 정찰 출격: 경로를 게이트웨이에 보내면 서버가 비행·탐지를 시뮬레이션해 모든 단말에 알린다
  const launchUav = () => {
    if (mode?.type !== 'uav') return;
    if (mode.pts.length < 2) { toast('경유점을 2개 이상 찍으세요', 'warn'); return; }
    const route = mode.pts;
    api<{ callsign: string }>(session.token, '/api/uav', { method: 'POST', body: JSON.stringify({ route }) })
      .then(s => { setMode(null); toast(`${s.callsign} 출격 · 정찰 경로 ${fmtLength(lineLength(route))}`, 'ok'); })
      .catch(e => toast(e.message, 'warn'));
  };

  // ── 유도선 ──
  const guideTo: { at: LngLat; label: string } | null = (() => {
    if (!guide) return null;
    if (guide.kind === 'point') return { at: guide.at, label: guide.label };
    if (guide.kind === 'target') { const t = targets[guide.id]; return t ? { at: [t.longitude, t.latitude], label: targetLabel(t) } : null; }
    if (guide.kind === 'pos') { const p = positions[guide.id]; return p ? { at: [p.lon, p.lat], label: p.callsign || p.display_name } : null; }
    const o = objects[guide.id];
    return o?.data.geom ? { at: geomCenter(o.data.geom), label: o.data.label || (o.kind === 'sos' ? `SOS ${o.callsign || o.author_name}` : '공유 지점') } : null;
  })();
  const guideLine: [LngLat, LngLat] | null = guideTo && reference ? [[reference.lon, reference.lat], guideTo.at] : null;
  // 도로 경로 (도보·차량): 유도 대상이 정해지면 둘 다 계산해 거리·시간을 비교하고, 고른 방식을 지도에 그린다
  const nav = useRoute(session.token, reference ? [reference.lon, reference.lat] : null, guideTo?.at ?? null);
  const navRoute = guideTo && navMode !== 'line' ? nav.res?.routes[navMode] ?? null : null;
  const mapRoute = useMemo(() => (navRoute ? {
    mode: navRoute.mode, coords: navRoute.coords, end: navRoute.end,
    start: reference ? [reference.lon, reference.lat] as LngLat : navRoute.start,
    turns: navRoute.steps.filter(st => !['depart', 'arrive', 'straight'].includes(st.turn)).map(st => st.at),
  } : null), [navRoute, reference?.lon, reference?.lat]); // eslint-disable-line react-hooks/exhaustive-deps

  // 지도 가운데를 패널에 가리지 않는 영역으로 맞춘다
  const portrait = vp.h > vp.w;
  const asideW = Math.min(360, Math.max(270, vp.w * 0.336));
  const padding = screen !== 'map'
    ? { left: DIAL_W, right: 0, top: 0, bottom: 0 }
    : asideCollapsed
      ? { left: DIAL_W + (portrait ? 0 : 20), right: portrait ? 0 : 56, top: 90, bottom: portrait ? 20 : 0 }
      : portrait
        ? { left: DIAL_W, right: 0, top: 90, bottom: Math.round(vp.h * (asideTall ? 0.84 : 0.61)) }
        : { left: DIAL_W + 60, right: asideW + GAP * 2, top: 90, bottom: 0 };
  // 경로 안내 패널(오른쪽 · 세로 화면은 위)이 열려 있으면 그만큼 비워 두고 경로를 맞춘다 (패널에 가려지지 않게)
  const navOpen = !!guideTo && screen === 'map';
  const NAV_PANEL_W = 360 + 52 + GAP * 2;
  const mapPadding = !navOpen ? padding
    : portrait ? { ...padding, top: padding.top + Math.round(vp.h * 0.4) }
      : { ...padding, right: padding.right + Math.min(NAV_PANEL_W, Math.max(0, vp.w - padding.left - padding.right - 240)) };

  const pageProps: PageProps = {
    session, targets: tacticalList, geo, link, now, onShowTarget: showTarget,
    onClose: () => setScreen('map'),
  };

  const mapObjects = useMemo(() => Object.values(objects).filter(o => o.kind !== 'msg' && o.kind !== 'bda' && o.kind !== 'ready' && o.kind !== 'alert'
    && !(o.kind === 'sos' && !activeSos(o))
    && !(o.kind === 'request' && ['done', 'cancelled', 'denied'].includes(String(o.data.status)))
    // 아폴로 적 접촉 보고는 실시간 표적이 살아 있는 동안 숨긴다 (같은 적이 두 번 그려지지 않게)
    && !(apolloTwin(o) && targets[apolloTwin(o)!])), [objects, targets]);

  // 4단계 흐름 막대·현황 보드에 쓰는 수치 (공유 객체가 바뀔 때만 계산)
  const flow = useMemo(() => opsCounts(objects), [objects]);
  // 경계 경보 배너에서 바로 다음 단계로 잇는 대상 (표적 t:<id> · 팀원 f:<id>)
  const gfTop = geofenceEvents[0] || null;
  const gfTarget = gfTop?.entityKey.startsWith('t:') ? targets[gfTop.entityKey.slice(2)] || null : null;
  const gfPos = gfTop?.entityKey.startsWith('f:') ? positions[gfTop.entityKey.slice(2)] || null : null;

  const picking = !!mode;

  // 관리자 대시보드 안: 왼쪽 메뉴가 화면을 바꾸고(atak-screen), 다른 메뉴의 '지도' 버튼이 위치를 보여 준다(atak-focus).
  // 이 안에서 화면이 바뀌면(닫기 등) 대시보드 메뉴도 따라가게 알린다.
  useEffect(() => {
    if (!EMBED_ADMIN) return;
    const on = (e: MessageEvent) => {
      if (e.origin !== location.origin || !e.data || typeof e.data !== 'object') return;
      if (e.data.type === 'atak-screen' && SCREEN_KEYS.includes(e.data.screen)) {
        setScreen(e.data.screen); setMeasuring(false); setMode(null);
      } else if (e.data.type === 'atak-focus' && Number.isFinite(e.data.lon) && Number.isFinite(e.data.lat)) {
        setScreen('map'); setFollow(null);
        map.current?.flyTo(e.data.lon, e.data.lat, 13);
      }
    };
    window.addEventListener('message', on);
    return () => window.removeEventListener('message', on);
  }, []);
  useEffect(() => {
    if (EMBED_ADMIN) window.parent?.postMessage({ type: 'atak-screen-changed', screen }, location.origin);
  }, [screen]);

  return (
    <TacProvider ctl={ctl} session={session} geo={geo} link={link} now={now} targets={targets} objects={objects}
      positions={positions} outbox={outbox} applyLocal={applyLocal} sendPtt={sendPtt}>
      <TacBridge onPut={fn => { tacPut.current = fn; }} />
      <div className={`app theme-${theme} ${asideCollapsed ? 'aside-collapsed' : ''} ${asideTall ? 'aside-tall' : ''} ${picking ? 'picking' : ''} ${screen !== 'map' ? 'on-page' : ''} ${EMBED_ADMIN ? 'embed-admin' : ''}`}>
        <MapView ref={map} token={session.token} targets={tacticalList} me={geo.fix} compass={compass} ao={tacticalAo} selectedId={selectedId}
          base={base} grid={grid} contours={contours} cctv={cctv} view3d={view3d} buildings={!!session.buildings} padding={mapPadding} measuring={measuring} measure={measure} symbolsVersion={symbolsVersion}
          guideLine={navRoute ? null : guideLine} route={mapRoute} trail={screen === 'track' ? history : trailPts} positions={teamPositions} objects={mapObjects} fireOverlay={fireOverlay} fieldOverlay={fieldOverlay} now={now}
          draft={mode?.type === 'draw' ? { kind: mode.kind, pts: mode.pts } : mode?.type === 'uav' ? { kind: 'line', pts: mode.pts } : null} picking={picking}
          uavs={uavs}
          onPick={onPick}
          onSelect={(id, at) => {
            setSelectedId(id);
            if (follow?.kind === 'target' && follow.id !== id) setFollow(null);
            const t = id ? targets[id] : null;
            if (t && at) targetMenu(t, at);
          }}
          onPositionTap={positionMenu}
          onMeTap={meMenu}
          onObjectTap={(id, at) => {
            const o = objects[id];
            if (o && at) objectMenu(o, at);
            else setSheet({ type: 'detail', id });
          }}
          onCctvTap={cam => setSheet({ type: 'cctv', cam })}
          onLongPress={(at, pt, armed) => { if (screen === 'map' && !mode) pointMenu(at, pt, armed); }}
          onUserMove={() => setFollow(null)} onView={setView}
          onMeasurePoint={pt => setMeasure(m => (m.length >= 2 ? [pt] : [...m, pt]))} />
        <div className="map-grid" aria-hidden />
        {screen === 'map' && fireWarnings.some(w => w.level !== 'info') && (() => {
          const top = fireWarnings.find(w => w.level === 'danger') || fireWarnings[0];
          const isDanger = top.level === 'danger';
          return (
            <div className={`fs-map-banner ${isDanger ? 'danger' : 'caution'}`} role="alert">
              <span className="fs-map-banner-tag">{isDanger ? '⚠ 화력 경고' : '⚠ 화력 주의'}</span>
              <span>{top.text}{fireWarnings.length > 1 ? ` 외 ${fireWarnings.length - 1}건` : ''}</span>
            </div>
          );
        })()}
        {geofenceEvents.length > 0 && (() => {
          const top = geofenceEvents[0];
          const danger = top.transition === 'enter';
          return (
            <div className={`gf-banner ${danger ? 'danger' : 'warn'}`} role="alert">
              <span className="gf-banner-tag">{danger ? '⚠ 경계 침입' : '⚠ 경계 이탈'}</span>
              <span>{top.message}{geofenceEvents.length > 1 ? ` 외 ${geofenceEvents.length - 1}건` : ''}</span>
              {gfTarget && (
                <span className="gf-banner-ops">
                  <button type="button" className="btn" title="이 표적으로 임무 생성 (② 임무 하달)" onClick={() => setSheet({ type: 'task', targetId: gfTarget.id })}>② 임무</button>
                  <button type="button" className="btn" title="이 표적으로 화력·유도 (③ 요청·실행)" onClick={() => openFire('cff', fireTargetOf(gfTarget))}>③ 화력</button>
                  <button type="button" className="btn" title="이 위치로 9-Line 의무후송 (③ 요청·실행)" onClick={() => openMedevac({ lat: gfTarget.latitude, lon: gfTarget.longitude })}>③ 9L</button>
                </span>
              )}
              {gfPos && (
                <button type="button" className="btn" title="이 위치로 9-Line 의무후송 (③ 요청·실행)" onClick={() => openMedevac({ lat: gfPos.lat, lon: gfPos.lon })}>③ 9L 후송</button>
              )}
              <button type="button" className="btn" onClick={() => setGeofenceEvents([])}>확인</button>
            </div>
          );
        })()}
        {screen !== 'map' && screen !== 'track' && <div className="page-veil" />}

        {/* 관리자 대시보드 안에서는 대시보드 왼쪽 메뉴가 화면을 고른다 (원형 다이얼·SOS 발신 대신. SOS 처리는 대시보드 SOS 메뉴) */}
        {!EMBED_ADMIN && (
          <Dial active={screen} onChange={k => { if (k === 'hud') askCompass(); setScreen(k); setMeasuring(false); setMode(null); }}
            sos={<SosButton myActive={mySos} fallback={() => map.current?.center() ?? null} onRaise={() => report(true)} />} />
        )}

        {screen === 'map' && (
          <MapScreen session={session} targets={summaryList} geo={geo} link={link} now={now} view={view} base={base}
            followingMe={follow?.kind === 'me'} measuring={measuring} measure={measure} wx={wx}
            selected={selected} followingTarget={follow?.kind === 'target' && follow.id === selectedId}
            reference={reference}
            controls={{
              zoomBy: d => map.current?.zoomBy(d),
              resetNorth: () => map.current?.resetNorth(),
              locate: locateMe,
              toggleBase: cycleBase,
              toggleMeasure: () => { setMeasuring(m => !m); setMeasure([]); },
            }}
            onSelect={id => {
              // 접촉 보고 줄: 표적 상세 대신 그 보고의 상세를 열고 지도를 옮긴다
              if (id && !targets[id] && objects[id]) { setSelectedId(null); focusObject(id); setSheet({ type: 'detail', id }); return; }
              setSelectedId(id);
              if (id) { setAsideCollapsed(false); const t = targets[id]; if (t) map.current?.easeTo(t.longitude, t.latitude); }
            }}
            onFollowTarget={() => selected && setFollow(f => (f?.kind === 'target' && f.id === selected.id ? null : { kind: 'target', id: selected.id }))}
            onOpenStatus={() => setScreen('status')}
            onRequestAt={(type, t) => setSheet({ type: 'request', at: null, target: t, initial: type })}
            onOpenFire={() => openFire('cff', selected ? fireTargetOf(selected) : centerTarget())}
            onFireAt={t => openFire('cff', fireTargetOf(t))}
            onOpenField={() => openFieldKit(fieldKitTab)}
            onOpenMedevac={() => openMedevac(selfLL)}
            onOpenMedevacAt={t => openMedevac({ lat: t.latitude, lon: t.longitude })}
            onTrackTarget={t => setFollow(f => (f?.kind === 'target' && f.id === t.id ? null : { kind: 'target', id: t.id }))}
            onGoStep={goStep}
            flowCounts={{ contacts: summaryList.length, missions: flow.missions, ops: flow.pendingOps, done: flow.doneOps }}
            bloodhoundId={bloodhound?.kind === 'target' ? bloodhound.id : null}
            onBloodhound={t => toggleBloodhound('target', t.id)}
            bloodhoundBadge={bhDest && bloodhoundInfo ? {
              label: bhDest.label, bearingText: bloodhoundInfo.bearingText, distanceText: bloodhoundInfo.distanceText,
              etaText: bloodhoundInfo.etaS != null ? `ETA ${bloodhoundInfo.etaText}` : bloodhoundInfo.closingMps < -0.05 ? '멀어짐' : '접근 없음',
            } : null}
            onBloodhoundOff={() => setBloodhound(null)}
            onTaskAt={t => setSheet({ type: 'task', targetId: t.id })}
            onOpenTask={openTask}
            onReportAt={reportAtTarget}
            onShareTarget={t => shareText(targetSummary(t), [t.longitude, t.latitude])}
            onGuide={t => setGuide({ kind: 'target', id: t.id })}
            asideCollapsed={asideCollapsed}
            asideTall={asideTall}
            onToggleAside={() => setAsideCollapsed(c => !c)}
            onToggleAsideTall={() => setAsideTall(t => !t)} />
        )}

        {screen === 'map' && (
          <>
            <div className={`map-controls lg ${ctlOpen ? '' : 'folded'}`} role="toolbar" aria-label="지도 조작">
              <button type="button" className="mc-fold" onClick={() => setCtlOpen(!ctlOpen)} aria-expanded={ctlOpen}
                aria-label={ctlOpen ? '지도 조작 접기' : '지도 조작 펼치기'} title={ctlOpen ? '접기' : '지도 조작 펼치기'}>
                <svg viewBox="0 0 24 24" aria-hidden="true">{ctlOpen ? <path d="M7 10l5 5 5-5" /> : <path d="M7 14l5-5 5 5" />}</svg>
              </button>
              {ctlOpen && <>
              <button type="button" className="mc-compass" onClick={() => map.current?.resetNorth()} aria-label="북쪽 위로">
                <svg className="needle" viewBox="0 0 24 24" style={{ transform: `rotate(${-view.bearing}deg)` }} aria-hidden="true">
                  <path className="tip" d="M12 2l4 10h-8z" /><path className="tail" d="M12 22l-4-10h8z" />
                </svg>
                <span className="mc-deg">{pad3((360 - view.bearing) % 360)}°</span>
              </button>
              <button type="button" onClick={() => map.current?.zoomBy(1)} aria-label="확대">
                <svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
              </button>
              <button type="button" onClick={() => map.current?.zoomBy(-1)} aria-label="축소">
                <svg viewBox="0 0 24 24"><path d="M5 12h14" /></svg>
              </button>
              <button type="button" className={measuring ? 'on' : ''} onClick={() => { setMeasuring(m => !m); setMeasure([]); }}
                aria-pressed={measuring} aria-label="거리·방위 측정" title={measuring ? '측정 끝내기 (Esc)' : '거리·방위 측정: 두 점을 차례로 누르세요'}>
                {I.measure}
              </button>
              <button type="button" className={`mc-3d ${view3d ? 'on' : ''}`} onClick={() => setView3d(!view3d)}
                aria-pressed={view3d} aria-label="3D 지도" title={view3d ? '3D 끄기 (평면 지도)' : '3D 지도: 지형·건물 입체, 두 손가락으로 기울이기'}>
                <span>{view3d ? '3D' : '2D'}</span>
              </button>
              <button type="button" className={`mc-3d ${grid ? 'on' : ''}`} onClick={() => setGrid(!grid)}
                aria-pressed={grid} aria-label="MGRS 격자" title={grid ? '격자 끄기' : 'MGRS 격자: 확대 시 1km, 축소 시 10km'}>
                <span>격자</span>
              </button>
              <button type="button" className={`mc-3d ${contours || base === 'topo' ? 'on' : ''}`} onClick={() => setContours(!contours)}
                disabled={base === 'topo'} aria-pressed={contours || base === 'topo'} aria-label="등고선"
                title={base === 'topo' ? '지형도에서는 등고선이 늘 보입니다' : contours ? '등고선 끄기' : '등고선: 계곡선 100m · 주곡선 20m (단계 11부터)'}>
                <span>등고</span>
              </button>
              <button type="button" className={`mc-3d mc-cctv ${cctv ? 'on' : ''}`} onClick={() => setCctv(!cctv)}
                aria-pressed={cctv} aria-label="공공 CCTV" title={cctv ? 'CCTV 끄기' : '공공 CCTV: 고속도로·국도 (확대 단계 9부터, 인터넷 필요)'}>
                <span>CCTV</span>
              </button>
              <button type="button" className={`mc-3d ${fireOpen ? 'on' : ''}`} onClick={() => openFire('cff', selected ? fireTargetOf(selected) : centerTarget())}
                aria-pressed={fireOpen} aria-label="화력·유도" title="화력·유도: CFF·수정사격·유도(IP/Lead)·LOS·NFA/RFA">
                <span>화력</span>
              </button>
              <button type="button" className={`mc-3d ${fieldKitOpen ? 'on' : ''}`} onClick={() => openFieldKit(fieldKitTab)}
                aria-pressed={fieldKitOpen} aria-label="야전키트" title="야전키트: HLZ 경사도·Bloodhound 추적·Geofence 경계">
                <span>야전</span>
              </button>
              <button type="button" className="mc-3d" onClick={() => openMedevac(selfLL)}
                aria-label="9-Line 의무후송" title="9-Line MEDEVAC 의무후송 전문">
                <span>9L</span>
              </button>
              <button
                type="button"
                className={`mc-base-btn ${base !== 'vector' ? 'on' : ''}`}
                onClick={cycleBase}
                aria-label="지도 레이어 전환"
                title={`지도 레이어: ${base === 'vector' ? '전술지도' : base === 'osm' ? 'OSM (오픈스트리트맵)' : base === 'sat' ? '위성지도' : '지형도 (1:50,000 양식)'} (클릭 시 순환)`}
              >
                {base === 'vector' ? (
                  <svg viewBox="0 0 24 24"><path d="M12 3l9 5-9 5-9-5z" /><path d="M3 13l9 5 9-5" /></svg>
                ) : base === 'osm' ? (
                  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14.5 14.5 0 0 1 0 18M12 3a14.5 14.5 0 0 0 0 18" /></svg>
                ) : base === 'topo' ? (
                  <svg viewBox="0 0 24 24"><path d="M3 18c3-1 4-5 7-5s4 3 7 2 3-3 4-3" /><path d="M5 13c2-1 3-4 6-4s3 2 5 1" /><path d="M8 8c1-1 2-3 4-3s2 1 3 1" /></svg>
                ) : (
                  <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" /><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" /><path d="M2 12h20" /></svg>
                )}
                <span className="mc-base-label">{base === 'vector' ? '전술' : base === 'osm' ? 'OSM' : base === 'sat' ? '위성' : '지형'}</span>
              </button>
              <button type="button" className={follow?.kind === 'me' ? 'on' : ''} onClick={locateMe} aria-label="내 위치">
                <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3.5" /><path d="M12 2v4M12 18v4M2 12h4M18 12h4" /></svg>
              </button>
              </>}
            </div>
          </>
        )}

        {trail && trailPts && !mode && screen === 'map' && (
          <div className="mode-bar lg trail-bar" role="status">
            <span>
              <b>이동궤적 · {trail.label}</b>
              {trailPts.length >= 2
                ? <> · {clock(trailPts[0].t)}–{clock(trailPts[trailPts.length - 1].t)} · {trailLengthKm(trailPts).toFixed(trailLengthKm(trailPts) < 10 ? 2 : 1)}km</>
                : ' · 기록 대기 중'}
            </span>
            {trailPts.length >= 2 && (
              <button type="button" className="btn" onClick={() => { const q = trailPts[trailPts.length - 1]; flyTo(q.lon, q.lat, Math.max(view.zoom, 13)); }}>현재 위치로</button>
            )}
            {trail.key === 'me' && trailPts.length > 0 && (
              <button type="button" className="btn" onClick={() => { if (window.confirm('내 이동궤적 기록을 지울까요?')) trails.clear('me'); }}>기록 지우기</button>
            )}
            <button type="button" className="btn" onClick={() => setTrail(null)}>닫기</button>
          </div>
        )}

        {fireOverlay && fireOverlay.features.length > 0 && !fireOpen && !mode && screen === 'map' && (
          <div className="mode-bar lg fire-bar" role="status">
            <span><b>화력·유도 표시</b> · 선 {fireOverlay.features.filter(f => f.properties.fs === 'line').length} · 구역 {fireOverlay.features.filter(f => f.properties.fs === 'area').length}</span>
            <button type="button" className="btn" onClick={() => setFireOpen(true)}>도구 열기</button>
            <button type="button" className="btn" onClick={() => { setFireOverlay(null); setFire(null); setFireWarnings([]); setLosState(null); }}>지우기</button>
          </div>
        )}

        {mode && (
          <div className="mode-bar lg" role="status">
            {mode.type === 'fire-pick' ? (
              <>
                <span><b>화력·유도</b> · {FIRE_PICK_KO[mode.field]} 지점을 지도에서 누르세요</span>
                {geo.fix && <button type="button" className="btn" onClick={() => onPick([geo.fix!.lon, geo.fix!.lat])}>내 위치</button>}
              </>
            ) : mode.type === 'hlz-pick' ? (
              <>
                <span><b>야전키트 · HLZ 경사도</b> · 착륙지 후보 지점을 지도에서 누르세요 (반경 50m 판정)</span>
                {geo.fix && <button type="button" className="btn" onClick={() => onPick([geo.fix!.lon, geo.fix!.lat])}>내 위치</button>}
              </>
            ) : mode.type === 'medevac-pick' ? (
              <>
                <span><b>9-Line MEDEVAC</b> · L1 픽업 지점을 지도에서 누르세요</span>
                {geo.fix && <button type="button" className="btn" onClick={() => onPick([geo.fix!.lon, geo.fix!.lat])}>내 위치</button>}
              </>
            ) : mode.type === 'relocate' ? (
              <>
                <span>지도를 눌러 <b>{objects[mode.id]?.data.tn ? String(objects[mode.id].data.tn) : '표적'} 새 위치</b>를 정하세요 (재관측)</span>
                {geo.fix && <button type="button" className="btn" onClick={() => onPick([geo.fix!.lon, geo.fix!.lat])}>내 위치</button>}
              </>
            ) : mode.type === 'uav' ? (
              <>
                <span><b>드론 정찰 경로</b> · 지도를 눌러 경유점을 찍으세요 · {drawInfo('line', mode.pts)}</span>
                <button type="button" className="btn" disabled={mode.pts.length <= 1} onClick={() => setMode({ ...mode, pts: mode.pts.slice(0, -1) })}>되돌리기</button>
                <button type="button" className="btn btn-primary" disabled={mode.pts.length < 2} onClick={launchUav}>출격</button>
              </>
            ) : mode.type === 'place' ? (
              <>
                <span>지도를 눌러 <b>{mode.kind === 'marker' ? '마커' : mode.kind === 'contact' ? '접촉 보고' : '요청'}</b> 위치를 정하세요</span>
                {geo.fix && <button type="button" className="btn" onClick={() => onPick([geo.fix!.lon, geo.fix!.lat])}>내 위치</button>}
              </>
            ) : (
              <>
                <span><b>{mode.kind === 'line' ? '선' : mode.kind === 'circle' ? '원형 구역' : '구역'} 그리기</b> · {drawInfo(mode.kind, mode.pts)}</span>
                <button type="button" className="btn" disabled={!mode.pts.length} onClick={() => setMode({ ...mode, pts: mode.pts.slice(0, -1) })}>되돌리기</button>
                <button type="button" className="btn btn-primary" onClick={finishDraw}>완료</button>
              </>
            )}
            <button type="button" className="btn" onClick={() => { const m = mode; setMode(null); if (m.type === 'fire-pick') setFireOpen(true); else if (m.type === 'hlz-pick') setFieldKitOpen(true); else if (m.type === 'medevac-pick') setMedevacOpen(true); }}>취소</button>
          </div>
        )}

        {screen === 'map' && (
          <UavHud uavs={uavs} token={session.token} onError={m => toast(m, 'warn')}
            onFocus={([lon, lat]) => flyTo(lon, lat, Math.max(view.zoom, 14))} />
        )}

        {guideTo && screen === 'map' && (
          <NavPanel label={guideTo.label} to={guideTo.at} from={reference} speedKn={reference?.speed ?? 0} mode={navMode} onMode={setNavMode}
            route={nav} onClose={() => setGuide(null)} onFit={pts => map.current?.fitPoints(pts)} />
        )}

        <AlertOverlay />
        <IncomingPopups onOpen={id => setSheet({ type: 'detail', id })} onOpenTask={openTask} />
        <SosBanner onFocus={focusObject} onGuide={id => { setGuide({ kind: 'obj', id }); setScreen('map'); }} />

        {screen === 'weather' && <WeatherScreen onClose={() => setScreen('map')} />}
        {screen === 'hud' && (
          <HudScreen fix={geo.fix} objects={Object.values(objects)} targets={tacticalList} team={teamPositions} uavs={uavs} onClose={() => setScreen('map')}
            onFocus={id => {
              setScreen('map');
              const u = uavs.find(x => x.id === id);
              if (u) flyTo(u.pos[0], u.pos[1], Math.max(view.zoom, 14));
              else if (targets[id]) showTarget(id);
              else if (positions[id]) showPosition(id);
              else focusObject(id);
            }} />
        )}
        {screen === 'ai' && (
          <Copilot onClose={() => setScreen('map')} onShowPosition={showPosition}
            onShowTarget={id => (objects[id]?.kind === 'task' ? openTask(id) : showTarget(id))} />
        )}
        {screen === 'team' && <Team onShowPosition={showPosition} onClose={() => setScreen('map')} />}
        {screen === 'radio' && <Comms onClose={() => setScreen('map')} />}
        {screen === 'tasks' && (
          <Tasks {...pageProps} tab={taskTab} onTab={setTaskTab} focusId={taskFocus} onOpen={id => setSheet({ type: 'detail', id })}
            onNewRequest={m => setSheet({ type: 'request', at: myLngLat(), target: m?.target, initial: m?.initial, mission: m?.mission })}
            onNewFire={m => {
              const c = missionCtx(m);
              openFire('cff', c.target ? fireTargetOf(c.target) : c.point ? pointTarget([c.point.lon, c.point.lat]) : null, undefined, c.mission);
            }}
            onNewMedevac={m => { const c = missionCtx(m); openMedevac(c.point, c.mission); }}
            onMapObject={id => focusObject(id)}
            onGoStep={goStep} />
        )}
        {screen === 'status' && <Status {...pageProps} onEdit={draft => setSheet({ type: 'object', draft })}
          onTask={id => setSheet({ type: 'task', targetId: id })} onOpenTask={openTask}
          onGoStep={goStep} onOpenTeam={() => setScreen('team')}
          onRelocate={id => { focusObject(id); setMode({ type: 'relocate', id }); }} />}
        {screen === 'sync' && <Sync onClose={() => setScreen('map')} />}
        {screen === 'track' && (
          <TrackHistory localMe={trails.get('me')} onClose={() => setScreen('map')}
            live={{ fix: geo.fix, sharing, lastSent, intervalMs: POS_INTERVAL[link.profile], onShare: setSharing }}
            onShow={pts => { setHistory(pts); if (pts && pts.length >= 2) map.current?.fitPoints(pts.map(q => [q.lon, q.lat])); }} />
        )}
        {screen === 'settings' && <Settings onClose={() => setScreen('map')} mapBounds={() => map.current?.bounds() ?? null} />}

        {fire && fireOpen && firePicture && (
          <FireSupportSheet
            state={fire}
            onChange={next => setFire(next)}
            onClose={() => { setFireOpen(false); setFireMission(null); }}
            mission={fireMission}
            onRequestPick={field => { setFireOpen(false); setMode({ type: 'fire-pick', field }); }}
            onFocus={pt => map.current?.easeTo(pt.lon, pt.lat)}
            picture={firePicture}
            los={fire?.tab === 'los' ? losProfile : null}
            losLoading={fire?.tab === 'los' && losActive && (!losCurrent || losCurrent.loading)}
            self={selfLL}
          />
        )}

        {fieldKitOpen && (
          <FieldKitSheet
            tab={fieldKitTab}
            onTab={t => { setFieldKitTab(t); if (t !== 'geofence') setFocusAreaId(null); }}
            onClose={() => { setFieldKitOpen(false); setFocusAreaId(null); }}
            self={selfLL}
            hlzPoint={hlzPoint}
            onHlzPoint={pt => { setHlzPoint(pt); if (pt) map.current?.flyTo(pt.lon, pt.lat, Math.max(view.zoom, 15)); }}
            hlz={fieldKitTab === 'hlz' ? hlzAssessment : null}
            hlzLoading={fieldKitTab === 'hlz' && hlzLoading}
            onRequestPick={() => { setFieldKitOpen(false); setMode({ type: 'hlz-pick' }); }}
            onFocus={pt => map.current?.easeTo(pt.lon, pt.lat)}
            onShareHlz={shareHlz}
            onMedevac={pt => {
              // 작성 중이던 9-Line 이 있으면 그 내용을 이어서 연다
              if (medevac) { setMedevac({ ...medevac, pickup: pt ?? medevac.pickup }); setMedevacOpen(true); setFieldKitOpen(false); setMode(null); setScreen('map'); }
              else openMedevac(pt);
            }}
            bloodhound={bloodhound}
            bloodhoundName={bhDest?.label || ''}
            bloodhoundInfo={bloodhoundInfo}
            onBloodhound={(kind, id) => toggleBloodhound(kind, id)}
            localRules={localGeofence}
            rules={geofenceRules}
            onGeofenceMode={setGeofenceMode}
            onGeofenceSound={setGeofenceSound}
            focusAreaId={focusAreaId}
          />
        )}
        {medevac && medevacOpen && (
          <MedevacSheet
            state={medevac}
            onChange={setMedevac}
            onClose={() => { setMedevacOpen(false); setMedevacMission(null); }}
            mission={medevacMission}
            onRequestPick={() => { setMedevacOpen(false); setMode({ type: 'medevac-pick' }); }}
            onFocus={pt => map.current?.easeTo(pt.lon, pt.lat)}
            self={selfLL}
            hlz={hlzAssessment}
            hlzLoading={hlzLoading}
            onOpenHlz={pt => { setFieldKitTab('hlz'); setHlzPoint(pt); map.current?.flyTo(pt.lon, pt.lat, Math.max(view.zoom, 15)); setFieldKitOpen(true); setMedevacOpen(false); }}
          />
        )}
        {radial && <RadialMenu {...radial} onClose={() => setRadial(null)} />}
        {sheet?.type === 'object' && <ObjectSheet draft={sheet.draft} onClose={() => setSheet(null)} />}
        {sheet?.type === 'request' && <RequestSheet at={sheet.at} target={sheet.target} initial={sheet.initial} mission={sheet.mission} onClose={() => setSheet(null)} />}
        {sheet?.type === 'task' && <TaskSheet initialTargetId={sheet.targetId} onClose={() => setSheet(null)} onSaved={openTask} />}
        {sheet?.type === 'cctv' && <CctvSheet cam={sheet.cam} onClose={() => setSheet(null)} />}
        {sheet?.type === 'detail' && (
          <ObjectDetail id={sheet.id} onClose={() => setSheet(null)}
            onEdit={draft => setSheet({ type: 'object', draft })}
            onGuide={id => { setGuide({ kind: 'obj', id }); setScreen('map'); }}
            onFocus={id => { focusObject(id); setSheet(null); }}
            onTask={id => setSheet({ type: 'task', targetId: id })} />
        )}

        {!link.online && (
          <div className="offline-banner" role="status">
            {link.mode === 'lora'
              ? `LTE 두절 · LoRa 메시 경유 중${link.mesh.snrDb != null ? ` · SNR ${link.mesh.snrDb.toFixed(1)}dB` : ''}${link.meshQueueLen ? ` · ACK 대기 ${link.meshQueueLen}건` : ''}`
              : link.mode === 'bridge'
                ? `LTE 두절 · 브리지 경유(팀 전달 확인)${link.meshQueueLen ? ` · ACK 대기 ${link.meshQueueLen}건` : ''}`
                : '통신 두절 · 재연결 중'}
            {link.lastMessageAt ? ` · ${age(link.lastMessageAt, now)} 전 정보 표시 중` : ''}
            {outbox.pending.length ? ` · 보낼 함 ${outbox.pending.length}건${outbox.pending.some(e => e.meshSent) ? ` (메시 전송 ${outbox.pending.filter(e => e.meshSent).length})` : ''}` : ''}
          </div>
        )}
      </div>
    </TacProvider>
  );
}

/** TacProvider 의 put 을 바깥(App) 에서 쓰게 넘겨 준다 */
function TacBridge({ onPut }: { onPut(fn: Tac['put']): void }) {
  const tac = useTac();
  onPut(tac.put);
  return null;
}

/** 화면 다이얼 + 알림 수: 내가 처리할 요청, 최근 10분 남의 교신, 진행 중인 남의 비상 */
function Dial({ active, onChange, sos }: { active: ScreenKey; onChange(k: ScreenKey): void; sos?: ReactNode }) {
  const tac = useTac();
  const me = tac.session.user.id;
  const os = Object.values(tac.objects);
  const taskBadge = useTaskBadge();
  const recent = tac.now - 10 * 60_000;
  const badges = {
    tasks: taskBadge,
    radio: active === 'radio' ? 0 : os.filter(o => o.kind === 'msg' && o.author_id !== me && Date.parse(o.created_at) > recent).length,
    team: os.filter(o => activeSos(o) && o.author_id !== me).length,
  };
  return <NavDial active={active} badges={badges} onChange={onChange} extra={sos} />;
}
