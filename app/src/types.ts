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
}

export interface Ao { lat: number; lon: number; radius_nm: number; from_unit: string }

export interface SessionInfo {
  token: string;
  user: { id: string; username: string; display_name: string; callsign: string | null; unit_id: string; role: string };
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

export interface MediaReport {
  id: string;
  author_id: string;
  author_name: string;
  callsign: string | null;
  media_type: 'photo' | 'video';
  filename: string;
  url: string;
  lat: number;
  lon: number;
  note: string;
  created_at: string;
}

export interface TeamMember {
  id: string;
  username: string;
  display_name: string;
  callsign: string | null;
  unit_id: string;
  unit_name: string;
  role: string;
  active: boolean;
}

