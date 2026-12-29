/** 게이트웨이가 보내는 표적 (식별, 기동, 제원, 무장, NLL 및 전술 조치 상세 포함) */
export interface Target {
  id: string;
  tn?: string;
  name?: string;
  type?: string;
  status?: string;
  latitude: number;
  longitude: number;
  altitude?: number;
  speed?: number;
  heading?: number;
  threat_score?: number;
  source_type?: string;
  symbol?: string;
  last_update?: string;
  /** 게이트웨이가 이 표적을 처음 받은 시각 (ATHENA 는 등록 시각을 주지 않는다) */
  first_seen?: string;
  // 상세 제원 및 전술 정보
  hull_number?: string;
  ship_class?: string;
  displacement?: string;
  dimensions?: string;
  propulsion?: string;
  crew?: string;
  weapons?: string;
  sensors?: string;
  nll_dist_km?: number;
  is_south?: boolean;
  roe?: string;
  action_plan?: string;
  /** 지상 부대 제대 (team·squad·platoon·company …) — 제대 표시를 그린다 */
  echelon?: string;
  /** 지휘소 깃대 */
  hq?: boolean;
}

export interface Ao { lat: number; lon: number; radius_nm: number; from_unit: string }

export interface SessionInfo {
  token: string;
  /** tn: 내 트랙 번호 — 내 위치가 ATHENA 에 이 번호의 아군 표적으로 보인다 */
  user: { id: string; username: string; display_name: string; callsign: string | null; unit_id: string; role: string; pending_unit_id?: string | null; tn?: string | null };
  unit: { id: string; name: string; echelon: string; echelon_ko: string; callsign: string | null; parent_id: string | null } | null;
  ao: Ao | null;
  /** 게이트웨이에 국가 건물 자료(3D 건물)가 있음 */
  buildings?: boolean;
}

export type Profile = 'lte' | 'sat';

/** 이중화 링크 모드 (linkRouter): LTE 정상 · LoRa 메시 전용 · 브리지 경유 · 통신 두절 */
export type LinkMode = 'lte' | 'lora' | 'bridge' | 'offline';

export interface MeshLinkInfo {
  /** 기기 선택·연결 이력이 있음 (기본 false = 설정 안 함) */
  configured: boolean;
  connecting: boolean;
  connected: boolean;
  ready: boolean;
  deviceName: string | null;
  channelIdx: number;
  channelName: string | null;
  /** KR920(920~923 MHz) 대역 정상 여부 (null = 확인 전) */
  bandOk: boolean | null;
  bandWarning: string | null;
  batteryPct: number | null;
  snrDb: number | null;
  hops: number | null;
  autoReconnect: boolean;
  reconnectAttempts: number;
  lastError: string | null;
}

export interface LinkState {
  /** 게이트웨이 WebSocket */
  online: boolean;
  /** 게이트웨이 ↔ ATHENA 본체 */
  athena: boolean | null;
  alertLevel: string | null;
  lastMessageAt: number;
  bytes: number;
  profile: Profile;
  /** linkRouter 모드 — LTE 정상이면 'lte' (기본값) */
  mode: LinkMode;
  /** linkRouter 상태 (HUD·설정 표시용) */
  linkMode: LinkMode;
  meshConnected: boolean;
  meshBandOk: boolean | null;
  meshQueueLen: number;
  mesh: MeshLinkInfo;
  lastPongAt: number;
  /** ping 무응답 2회 — LTE 불안정 경고 */
  lteUnstable: boolean;
  /** 5분 내 3회 전환 → 60초 고정 중 */
  flapHold: boolean;
}

// ATHENA 와 같은 NTDS 관례 색 (src/types.ts STATUS_MAP)
export const STATUS: Record<string, { color: string; ko: string }> = {
  friendly: { color: '#4aa8ff', ko: '아군' },
  enemy: { color: '#ff4040', ko: '적군' },
  neutral: { color: '#2fd36b', ko: '중립' },
  unidentified: { color: '#f5d000', ko: '미식별' },
  danger: { color: '#ff8a1f', ko: '위험' },
};
export const statusOf = (t: Pick<Target, 'status'>) => STATUS[t.status || ''] || { color: '#94a3b8', ko: '미분류' };

export const TYPE_KO: Record<string, string> = {
  ship: '수상', submarine: '수중', aircraft: '항공', land: '지상', space: '우주',
};
export const isOwnShip = (t: Pick<Target, 'id'>) => t.id === 'own_ship_01' || t.id === 'own_ship' || t.id === '자함';
export const targetLabel = (t: Target) => t.tn && t.tn !== '자함' ? t.tn : t.name || t.id;

/** 접촉 보고의 이동 방향: 현장에서 빨리 고르도록 8방위 */
export const DIRECTIONS: { deg: number; ko: string }[] = [
  { deg: 0, ko: '북' }, { deg: 45, ko: '북동' }, { deg: 90, ko: '동' }, { deg: 135, ko: '남동' },
  { deg: 180, ko: '남' }, { deg: 225, ko: '남서' }, { deg: 270, ko: '서' }, { deg: 315, ko: '북서' },
];
/** 이 활동일 때만 이동 방향·속도를 받는다 */
export const MOVING_ACTIVITY = ['이동', '공격', '철수', '정찰'];
export const SPEED_UNIT_KO: Record<string, string> = { kmh: 'km/h', kn: 'kn' };

/** 접촉 보고의 이동: 방향(°)과 노트 환산 속도 (지도 속도벡터·접근 판단은 ATHENA 표적처럼 노트로 계산). 없으면 null */
export function contactMotion(d: Record<string, unknown>) {
  const speed = Number(d.speed);
  if (d.heading == null || !(speed > 0) || !MOVING_ACTIVITY.includes(String(d.activity))) return null;
  const heading = Number(d.heading);
  const unit = d.speed_unit === 'kn' ? 'kn' : 'kmh';
  const dir = DIRECTIONS.find(x => x.deg === heading)?.ko || `${String(heading).padStart(3, '0')}°`;
  return { heading, kn: unit === 'kn' ? speed : speed / 1.852, text: `${dir} ${speed}${SPEED_UNIT_KO[unit]}` };
}

export type Role = 'member' | 'leader' | 'admin';
export const ROLE_KO: Record<string, string> = { member: '대원', leader: '지휘자', admin: '관리자' };

export interface TeamMember {
  id: string;
  username: string;
  display_name: string;
  callsign: string | null;
  unit_id: string;
  unit_name: string;
  role: Role;
  active: boolean;
  manageable: boolean;
  /** 소속 변경 요청(승인 대기) */
  pending_unit_id?: string | null;
  pending_unit_name?: string | null;
  /** 내가 그 요청을 승인·거절할 수 있는가 */
  approvable?: boolean;
}

/** 팀원 위치 (PLI). t 는 서버가 받은 시각(ms) */
export interface Position {
  user_id: string;
  tn?: string | null;
  username: string;
  display_name: string;
  callsign: string | null;
  unit_id: string;
  role: Role;
  lat: number;
  lon: number;
  accuracy: number | null;
  heading: number | null;
  speed: number | null;
  symbol: string | null;
  state: string | null;
  t: number;
}

/** 드론 정찰 (게이트웨이 시뮬레이션). 좌표는 [경도, 위도] */
export interface UavSortie {
  id: string;
  callsign: string;
  user_id: string;
  state: 'flying' | 'done';
  route: [number, number][];
  /** 지나온 비행 궤적 */
  trail: [number, number][];
  pos: [number, number];
  heading: number;
  alt: number;
  /** m/s */
  speed: number;
  /** 0~1 */
  progress: number;
  remain_s: number;
  sensor_m: number;
  detected: number;
  started: number;
  /** apollo: APOLLO 연동 실기체(폰) — 경로·진행률이 없고 중지할 수 없다 */
  kind?: 'apollo';
}

/** APOLLO 실시간 표적(APL-드론-번호)과 짝인 적 접촉 보고(apollo-드론-번호): 실시간 표적이 있으면 그쪽만 보인다 */
export const apolloTwin = (o: SharedObject) => (o.data.apollo ? `APL-${o.id.slice('apollo-'.length)}` : null);

export type ObjectKind = 'marker' | 'line' | 'area' | 'contact' | 'request' | 'sos' | 'msg' | 'task' | 'bda' | 'ready' | 'alert';
export type Geom =
  | { type: 'Point'; coordinates: [number, number] }
  | { type: 'LineString'; coordinates: [number, number][] }
  | { type: 'Polygon'; coordinates: [number, number][][] };

export interface Ack { user_id: string; callsign: string; at: string }
export interface StatusLog { status: string; by: string; note: string; at: string }

/** 팀 공유 객체. pending 은 아직 서버에 닿지 않은 내 변경 */
export interface SharedObject {
  id: string;
  kind: ObjectKind;
  unit_id: string;
  scope: 'all' | 'unit';
  author_id: string;
  author_name: string;
  callsign: string | null;
  data: {
    geom?: Geom;
    label?: string;
    note?: string;
    icon?: string;
    color?: string;
    symbol?: string;
    status?: string;
    affiliation?: string;
    echelon?: string;
    count?: number;
    file?: { id: string; url: string; mime: string };
    /** 첨부 사진·영상의 작은 썸네일 (JPEG data URI). 지도는 원본 대신 이것을 그린다 */
    thumb?: string;
    /** 다른 팀원이 근거리로 받아 대신 올린 표적: 실제로 올린 사람 (서버가 기록) */
    relay?: { user_id: string; name: string; at: string };
    channel?: string;
    text?: string;
    type?: string;
    fields?: Record<string, string>;
    priority?: string;
    target_id?: string;
    /** 접촉 보고 재관측 이력: 옮기기 전 위치들 (오래된 것부터, 서버가 최근 50개만 둔다) */
    track?: { lon: number; lat: number; at: string }[];
    /** MeshCore 메시 경유로 들어온 객체 (선택) */
    source?: 'mesh';
    acks?: Ack[];
    log?: StatusLog[];
    [k: string]: unknown;
  };
  rev: number;
  seq: number;
  created_at: string;
  updated_at: string;
  pending?: boolean;
}

/** 공공 도로 CCTV (게이트웨이 /api/cctv, 출처 ITS). url 은 HLS 실시간 영상 주소 */
export interface Cctv {
  id: string;
  name: string;
  lat: number;
  lon: number;
  url: string;
  road: 'ex' | 'its';
}

/** 무전(PTT) 송신자 */
export interface PttSpeaker {
  user_id: string;
  username?: string;
  display_name: string;
  callsign: string;
  role?: string;
  unit_id?: string;
  unit_name?: string | null;
  unit_callsign?: string | null;
}

/** 교신망별 현재 송신 중인 화자 (ptt_floors) */
export interface PttFloorItem {
  net_id: string;
  speaker: PttSpeaker;
  started_at: number;
  remaining_s: number;
}
