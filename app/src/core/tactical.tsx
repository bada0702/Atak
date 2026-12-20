import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useGateway, type Units } from '../athena';
import { makeThumb } from './media';
import type { GeoState } from '../geo';
import type { LinkState, ObjectKind, Position, Profile, SessionInfo, SharedObject, Target } from '../types';
import { useToast, type Tone } from '../ui/Toast';
import { newId } from './api';
import type { OutboxApi } from './outbox';
import { usePtt, type PttUi } from '../features/usePtt';

export type Theme = 'dusk' | 'day' | 'night';

/** 단말 설정·조작 (상태 막대에서 바꾼다) */
export interface Ctl {
  setProfile(p: Profile): void;
  logout(): void;
  /** 표적·공유 객체를 서버에서 다시 받는다. 연결이 없으면 false */
  resync(): boolean;
  syncing: boolean;
  /** 개인 설정을 바꾼 뒤 세션(사용자·소속·토큰)을 새 값으로 바꾼다 */
  updateSession(patch: Partial<SessionInfo>): void;
  /** 내 위치를 팀에 보고하는가 */
  sharing: boolean;
  setSharing(v: boolean): void;
  theme: Theme;
  setTheme(t: Theme): void;
  /** 내 위치 표시에 쓸 부호 (보병·전차 …) */
  mySymbol: string;
  setMySymbol(s: string): void;
}

/** 화면 어디서나 쓰는 전술 상태와 공유 조작 */
export interface Tac {
  ctl: Ctl;
  session: SessionInfo;
  token: string;
  geo: GeoState;
  link: LinkState;
  now: number;
  targets: Record<string, Target>;
  objects: Record<string, SharedObject>;
  positions: Record<string, Position>;
  units: Units | null;
  outbox: OutboxApi;
  toast(text: string, tone?: Tone, ms?: number): void;
  /** 공유 객체 만들기·고치기. 보낼 함을 거쳐 보내고 화면에는 바로 반영한다. 객체 ID 를 돌려준다. */
  put(kind: ObjectKind, data: SharedObject['data'], opts?: { id?: string; scope?: 'all' | 'unit'; file?: { blob: Blob; name: string }; label?: string }): string;
  del(id: string): void;
  /** 팀원에게 근거리로 받은 표적을 합친다 (더 새 것만). 망이 돌아오면 서버에 중계한다. 합친 수를 돌려준다. */
  receive(list: SharedObject[]): number;
  ack(id: string): void;
  setStatus(id: string, status: string, note?: string, extra?: { debrief: Record<string, unknown> }): void;
  canEdit(o: SharedObject): boolean;
  canCommand(unitId: string): boolean;
  unitName(unitId: string): string;
  /** 제대 편성을 다시 읽는다 (제대 추가·삭제 뒤). */
  reloadUnits(): void;
  /** 실시간 무전(PTT) */
  ptt: PttUi;
}

const Ctx = createContext<Tac | null>(null);
export function useTac(): Tac {
  const v = useContext(Ctx);
  if (!v) throw new Error('TacProvider 밖');
  return v;
}

const KIND_KO: Record<ObjectKind, string> = {
  marker: '마커', line: '선', area: '구역', contact: '접촉 보고', request: '요청', sos: '비상 경보', msg: '교신', task: '임무', bda: '교전 결과', ready: '전투력 보고', alert: '긴급 알림',
};

export function TacProvider({ children, ctl, session, geo, link, now, targets, objects, positions, outbox, applyLocal, sendPtt }: {
  children: ReactNode; ctl: Ctl; session: SessionInfo; geo: GeoState; link: LinkState; now: number;
  targets: Record<string, Target>; objects: Record<string, SharedObject>; positions: Record<string, Position>;
  outbox: OutboxApi; applyLocal(o: SharedObject | { id: string; deleted: true }): void;
  sendPtt(payload: Record<string, unknown>): boolean;
}) {
  const toast = useToast();
  const token = session.token;
  const user = session.user;
  const [unitsRev, setUnitsRev] = useState(0);
  const reloadUnits = useCallback(() => setUnitsRev(r => r + 1), []);
  const ptt = usePtt({ send: sendPtt, online: link.online, me: user, toast });
  const unitsRes = useGateway<Units>(`/api/units?r=${unitsRev}`, token, link.profile, 300_000);
  const units = unitsRes.data;

  const parentOf = useMemo(() => {
    const m = new Map<string, string | null>();
    for (const u of units?.all || [...(units?.chain || []), ...(units?.children || []), ...(units?.siblings || [])]) m.set(u.id, u.parent_id);
    return m;
  }, [units]);

  const isUnder = useCallback((unitId: string, ancestor: string) => {
    let cur: string | null | undefined = unitId;
    for (let i = 0; cur && i < 32; i++) {
      if (cur === ancestor) return true;
      cur = parentOf.get(cur);
    }
    return false;
  }, [parentOf]);

  const canCommand = useCallback((unitId: string) =>
    user.role === 'admin' || (user.role === 'leader' && isUnder(unitId, user.unit_id)), [isUnder, user]);
  const canEdit = useCallback((o: SharedObject) => o.author_id === user.id || canCommand(o.unit_id), [canCommand, user.id]);
  const unitName = useCallback((id: string) => units?.all?.find(u => u.id === id)?.name || id, [units]);

  const put = useCallback<Tac['put']>((kind, data, opts = {}) => {
    const id = opts.id || newId(kind[0]);
    const prev = objects[id];
    const ts = new Date().toISOString();
    const localUrl = opts.file ? URL.createObjectURL(opts.file.blob) : '';
    const send = (data: SharedObject['data']) => {
      applyLocal({
        id, kind, unit_id: prev?.unit_id || user.unit_id, scope: opts.scope || prev?.scope || 'all',
        author_id: prev?.author_id || user.id, author_name: prev?.author_name || user.display_name,
        callsign: prev?.callsign ?? user.callsign,
        data: { ...data, ...(opts.file ? { file: { id: '', url: localUrl, mime: opts.file.blob.type } } : {}),
          ...(kind === 'request' || kind === 'sos' ? { status: prev?.data.status || 'sent', log: prev?.data.log, acks: prev?.data.acks } : {}),
          ...(kind === 'task' ? { status: prev?.data.status || 'draft', log: prev?.data.log, debrief: prev?.data.debrief } : {}) },
        rev: (prev?.rev || 0) + 1, seq: prev?.seq || 0, created_at: prev?.created_at || ts, updated_at: ts, pending: true,
      });
      outbox.enqueue({
        key: `obj:${id}`, method: 'PUT', path: `/api/objects/${encodeURIComponent(id)}`,
        body: { kind, scope: opts.scope || prev?.scope || 'all', data }, file: opts.file,
        label: opts.label || `${KIND_KO[kind]}${data.label ? ` · ${data.label}` : ''}`,
      });
    };
    // 사진·영상을 붙이면 작은 썸네일을 본문에 같이 싣는다 — 지도는 원본을 내려받지 않고 이것만 그린다
    const media = opts.file && /^(image|video)\//.test(opts.file.blob.type) && kind !== 'msg' && !data.thumb;
    if (media) makeThumb(opts.file!.blob).then(thumb => send(thumb ? { ...data, thumb } : data), () => send(data));
    else send(data);
    return id;
  }, [applyLocal, objects, outbox, user]);

  const del = useCallback((id: string) => {
    const o = objects[id];
    applyLocal({ id, deleted: true });
    outbox.enqueue({ key: `obj:${id}`, method: 'DELETE', path: `/api/objects/${encodeURIComponent(id)}`, label: `${o ? KIND_KO[o.kind] : '객체'} 삭제` });
  }, [applyLocal, objects, outbox]);

  const receive = useCallback((list: SharedObject[]) => {
    let n = 0;
    for (const o of list) {
      const cur = objects[o.id];
      // 내가 아직 안 보낸 변경이 있거나 내 판이 같거나 더 새 것이면 그대로 둔다
      // 서버(…+00:00)와 단말(…Z) 시각 형식이 달라 문자열로 비교하면 같은 초에서 틀린다 → 시각 값으로 비교
      if (cur && (cur.pending || Date.parse(cur.updated_at) >= Date.parse(o.updated_at))) continue;
      // 중계가 끝날 때까지 미전송으로 둔다 — 전체 다시 받기에서도 지워지지 않는다
      applyLocal({ ...o, pending: true });
      outbox.enqueue({
        key: `relay:${o.id}`, method: 'PUT', path: `/api/objects/${encodeURIComponent(o.id)}/relay`,
        // author_id 는 보내지 않는다 — 서버가 인증 토큰의 주체를 작성자로 강제하고, 중계자·시각을 data.relay 에 기록한다
        body: { kind: o.kind, scope: o.scope, data: o.data },
        label: `팀원 수신 중계 · ${KIND_KO[o.kind]}${o.data.label ? ` · ${o.data.label}` : ''}`,
      });
      n++;
    }
    return n;
  }, [applyLocal, objects, outbox]);

  const ack = useCallback((id: string) => {
    const o = objects[id];
    if (o && !o.data.acks?.some(a => a.user_id === user.id)) {
      applyLocal({ ...o, data: { ...o.data, acks: [...(o.data.acks || []), { user_id: user.id, callsign: user.callsign || user.display_name, at: new Date().toISOString() }] } });
    }
    outbox.enqueue({ key: `ack:${id}`, method: 'POST', path: `/api/objects/${encodeURIComponent(id)}/ack`, label: '수신 확인' });
  }, [applyLocal, objects, outbox, user]);

  const setStatus = useCallback<Tac['setStatus']>((id, status, note = '', extra) => {
    const o = objects[id];
    if (o) applyLocal({ ...o, data: { ...o.data, status, ...extra }, pending: true });
    outbox.enqueue({
      key: `st:${id}:${Date.now()}`, method: 'POST', path: `/api/objects/${encodeURIComponent(id)}/status`,
      body: { status, note, ...extra }, label: o?.kind === 'task' ? '임무 처리' : '요청 처리',
    });
  }, [applyLocal, objects, outbox]);

  // 썸네일이 없는 옛 첨부: 고칠 권한이 있는 단말이 원본을 한 번만 받아 썸네일을 채워 넣는다 (그 뒤로는 누구도 원본을 받지 않는다)
  const thumbTried = useRef(new Set<string>());
  const thumbBusy = useRef(false);
  useEffect(() => {
    if (!link.online || thumbBusy.current) return;
    const o = Object.values(objects).find(x => x.kind !== 'msg' && !x.pending && !x.data.thumb && !!x.data.file?.url
      && !x.data.file.url.startsWith('blob:') && /^(image|video)\//.test(x.data.file.mime || '') && canEdit(x) && !thumbTried.current.has(x.id));
    if (!o) return;
    thumbTried.current.add(o.id);
    thumbBusy.current = true;
    fetch(o.data.file!.url, { headers: { Authorization: `Bearer ${token}` } })
      .then(r => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
      .then(b => makeThumb(b.type ? b : new Blob([b], { type: o.data.file!.mime })))
      .then(thumb => { if (thumb) put(o.kind, { ...o.data, thumb }, { id: o.id, scope: o.scope, label: '썸네일 생성' }); })
      .catch(() => { /* 받지 못하면 아이콘으로 남는다 */ })
      .finally(() => { thumbBusy.current = false; });
  }, [objects, link.online, canEdit, put, token]);

  const value: Tac = {
    ctl, session, token, geo, link, now, targets, objects, positions, units, outbox, toast,
    put, del, receive, ack, setStatus, canEdit, canCommand, unitName, reloadUnits, ptt,
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** 위치 보고가 얼마나 오래됐는가: 정상 · 지연 · 두절 */
export function staleness(t: number, now: number): 'live' | 'late' | 'lost' {
  const s = (now - t) / 1000;
  return s < 45 ? 'live' : s < 180 ? 'late' : 'lost';
}

export const STALE_KO = { live: '정상', late: '지연', lost: '두절' } as const;

/** 진행 중인 비상 경보 */
export const activeSos = (o: SharedObject) => o.kind === 'sos' && !['cancelled', 'done'].includes(String(o.data.status));
