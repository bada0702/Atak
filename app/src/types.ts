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
}

export type Profile = 'lte' | 'sat';

export interface LinkState {
  /** 게이트웨이 WebSocket */
  online: boolean;
  /** 게이트웨이 ↔ ATHENA 본체 */
  athena: boolean | null;
  alertLevel: string | null;
  lastMessageAt: number;
  bytes: number;
  profile: Profile;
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

export type ObjectKind = 'marker' | 'line' | 'area' | 'contact' | 'request' | 'sos' | 'msg' | 'task' | 'bda' | 'ready';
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
    channel?: string;
    text?: string;
    type?: string;
    fields?: Record<string, string>;
    priority?: string;
    target_id?: string;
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
