/**
 * 관리자 대시보드 공통: 세션(단말 앱과 따로 저장), 게이트웨이 주기 조회, 화면 전역 상태.
 * 관리자 화면은 PC 웹 브라우저·내부망 전용이라 WebSocket 대신 짧은 주기로 다시 읽는다.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../core/api';
import { applyObjects } from '../useLink';
import { setSymbols, type SymbolDef } from '../map/ntds';
import type { Position, SessionInfo, SharedObject, Target, TeamMember } from '../types';

const KEY = 'athena_admin_session';
export const loadAdmin = (): SessionInfo | null => {
  try { return JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch { return null; }
};
export const saveAdmin = (s: SessionInfo | null) => {
  try { if (s) sessionStorage.setItem(KEY, JSON.stringify(s)); else sessionStorage.removeItem(KEY); } catch { /* 무시 */ }
};

export interface Unit { id: string; name: string; echelon: string; echelon_ko: string; callsign: string | null; parent_id: string | null }
export interface Member extends TeamMember { token_issued_at?: string | null; token_expires_at?: string | null; tokens_revoked_at?: string | null }
export interface Equipment {
  id: string; unit_id: string; name: string; category: string; serial: string; qty: number;
  status: 'ok' | 'limited' | 'down'; note: string; updated_by: string; updated_at: string;
}

/** 표적 만들기·고치기 요청: id 가 있으면 그 표적 고치기, 없으면 (좌표가 있으면 그 자리에) 새로 만들기 */
export interface EditReq {
  id?: string; lon?: number; lat?: number; n?: number;
  /** 원형 메뉴에서 고른 종류 (새로 만들 때 양식을 미리 채운다) */
  preset?: { kind: 'contact' | 'marker'; affiliation?: string; symbol?: string; icon?: string };
  /** 지도에서 그린 선·구역 (원은 구역 + 중심·반경) — 새로 만들 때 */
  draw?: DrawnShape;
}
export interface DrawnShape {
  kind: 'line' | 'area';
  geom: { type: 'LineString'; coordinates: [number, number][] } | { type: 'Polygon'; coordinates: [number, number][][] };
  circle?: { c: [number, number]; r: number };
  /** 그린 도구 (이름 기본값·안내용) */
  tool: 'line' | 'area' | 'circle' | 'rect';
}

export interface AdminData {
  session: SessionInfo;
  token: string;
  targets: Target[];
  objects: Record<string, SharedObject>;
  positions: Position[];
  units: Unit[];
  echelons: Record<string, string>;
  members: Member[];
  equipment: Equipment[];
  athena: { connected: boolean; alert_level: string | null } | null;
  online: boolean;
  /** 게이트웨이 호출 (토큰을 붙이고, 401 이면 로그아웃) */
  call<T = unknown>(path: string, init?: RequestInit): Promise<T>;
  reload(): void;
  toast(text: string, tone?: 'ok' | 'bad' | 'info'): void;
  unitName(id: string | null | undefined): string;
  /** 상황 지도로 가서 그 위치를 보여 준다 */
  focus(lon: number, lat: number): void;
  focusAt: { lon: number; lat: number; n: number } | null;
  /** ATHENA 부호 정의를 받을 때마다 오른다 (부호 그림 다시 그리기) */
  symVer: number;
  /** 표적 관리 화면을 열어 표적을 만들거나 고친다 */
  edit(req: EditReq | null): void;
  editing: EditReq | null;
}

const Ctx = createContext<AdminData | null>(null);
export function useAdmin(): AdminData {
  const v = useContext(Ctx);
  if (!v) throw new Error('AdminProvider 밖');
  return v;
}

export function AdminProvider({ session, onLogout, onFocus, onEdit, children }: {
  session: SessionInfo; onLogout(): void; onFocus(): void; onEdit(): void; children: ReactNode;
}) {
  const token = session.token;
  const [targets, setTargets] = useState<Target[]>([]);
  const [objects, setObjects] = useState<Record<string, SharedObject>>({});
  const [positions, setPositions] = useState<Position[]>([]);
  const [units, setUnits] = useState<Unit[]>([]);
  const [echelons, setEchelons] = useState<Record<string, string>>({});
  const [members, setMembers] = useState<Member[]>([]);
  const [equipment, setEquipment] = useState<Equipment[]>([]);
  const [athena, setAthena] = useState<AdminData['athena']>(null);
  const [online, setOnline] = useState(true);
  const [toasts, setToasts] = useState<{ id: number; text: string; tone: string }[]>([]);
  const [focusAt, setFocusAt] = useState<AdminData['focusAt']>(null);
  const [symVer, setSymVer] = useState(0);
  const [editing, setEditing] = useState<EditReq | null>(null);
  const seq = useRef(0);
  const logout = useRef(onLogout);
  logout.current = onLogout;

  const call = useCallback(async <T,>(path: string, init?: RequestInit): Promise<T> => {
    try {
      const r = await api<T>(token, path, init);
      setOnline(true);
      return r;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) logout.current();
      if (e instanceof ApiError && e.status === 0) setOnline(false);
      throw e;
    }
  }, [token]);

  const toast = useCallback((text: string, tone = 'info') => {
    const id = Date.now() + Math.random();
    setToasts(t => [...t, { id, text, tone }]);
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), 4500);
  }, []);

  const loadFast = useCallback(async () => {
    const [t, p] = await Promise.all([
      call<Target[]>('/api/admin/targets'),
      call<Position[]>('/api/team/positions'),
    ]);
    setTargets(t);
    setPositions(p);
    // 공유 객체는 마지막 seq 이후 바뀐 것만 (여러 묶음이면 끝까지)
    for (let i = 0; i < 50; i++) {
      const r = await call<{ items: SharedObject[]; seq: number; more: boolean }>(`/api/objects?since=${seq.current}`);
      seq.current = r.seq;
      if (r.items.length) setObjects(o => applyObjects(o, r.items));
      if (!r.more) break;
    }
  }, [call]);

  const loadSlow = useCallback(async () => {
    const [u, m, e, s] = await Promise.all([
      call<{ all: Unit[]; echelons: Record<string, string> }>('/api/units'),
      call<Member[]>('/api/team/members'),
      call<Equipment[]>('/api/admin/equipment'),
      call<{ athena: { connected: boolean; alert_level: string | null } }>('/api/status'),
    ]);
    setUnits(u.all);
    setEchelons(u.echelons);
    setMembers(m);
    setEquipment(e);
    setAthena(s.athena);
    // ATHENA 사용자 정의 부호 (없거나 실패하면 내장 부호로 그린다)
    call<{ symbols: SymbolDef[] }>('/api/athena/symbols').then(r => {
      if (r?.symbols?.length) { setSymbols(r.symbols); setSymVer(v => v + 1); }
    }).catch(() => { /* 내장 부호 */ });
  }, [call]);

  const reload = useCallback(() => {
    loadFast().catch(() => { /* 다음 주기에 다시 */ });
    loadSlow().catch(() => { /* 다음 주기에 다시 */ });
  }, [loadFast, loadSlow]);

  useEffect(() => {
    reload();
    const a = window.setInterval(() => loadFast().catch(() => {}), 3000);
    const b = window.setInterval(() => loadSlow().catch(() => {}), 15000);
    return () => { window.clearInterval(a); window.clearInterval(b); };
  }, [reload, loadFast, loadSlow]);

  const unitName = useCallback((id: string | null | undefined) => (id && units.find(u => u.id === id)?.name) || id || '-', [units]);
  const focusRef = useRef(onFocus);
  focusRef.current = onFocus;
  const focus = useCallback((lon: number, lat: number) => {
    setFocusAt(f => ({ lon, lat, n: (f?.n || 0) + 1 }));
    focusRef.current();
  }, []);

  const editRef = useRef(onEdit);
  editRef.current = onEdit;
  const edit = useCallback((req: EditReq | null) => {
    setEditing(req && { ...req, n: Date.now() });
    if (req) editRef.current();
  }, []);

  const value: AdminData = {
    session, token, targets, objects, positions, units, echelons, members, equipment, athena, online,
    call, reload, toast, unitName, focus, focusAt, symVer, edit, editing,
  };
  return (
    <Ctx.Provider value={value}>
      {children}
      <div className="ad-toasts" role="status">
        {toasts.map(t => <div key={t.id} className={`ad-toast ${t.tone}`}>{t.text}</div>)}
      </div>
    </Ctx.Provider>
  );
}

/** 오류를 알림으로 돌려 주는 실행 도우미 */
export function useAct() {
  const d = useAdmin();
  return async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      await fn();
      if (ok) d.toast(ok, 'ok');
      d.reload();
      return true;
    } catch (e) {
      d.toast(e instanceof Error ? e.message : String(e), 'bad');
      return false;
    }
  };
}

export const fmt = (iso?: string | null) => (iso ? new Date(iso).toLocaleString('ko-KR', { hour12: false }) : '-');
export const pointOf = (o: SharedObject): [number, number] | null => {
  const g = o.data.geom as { type: string; coordinates: unknown } | undefined;
  if (!g) return null;
  if (g.type === 'Point') return g.coordinates as [number, number];
  const first = (g.type === 'Polygon' ? (g.coordinates as number[][][])[0]?.[0] : (g.coordinates as number[][])[0]);
  return first ? [first[0], first[1]] : null;
};
