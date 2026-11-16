import { useCallback, useEffect, useRef, useState } from 'react';
import { kvGet, kvSet } from './core/idb';
import type { LinkState, Position, Profile, SharedObject, Target } from './types';

type Targets = Record<string, Target>;
type Objects = Record<string, SharedObject>;
type Positions = Record<string, Position>;
const PROFILE_KEY = 'athena_mobile_profile';

function savedProfile(): Profile {
  try {
    return localStorage.getItem(PROFILE_KEY) === 'sat' ? 'sat' : 'lte';
  } catch {
    return 'lte';
  }
}

/** 변경분 적용: 값이 null 인 필드는 지운다. */
export function applyDelta(prev: Targets, upd: Partial<Target>[], rm: string[]): Targets {
  const next = { ...prev };
  for (const u of upd) {
    if (!u.id) continue;
    const merged: Record<string, unknown> = { ...(next[u.id] || {}) };
    for (const [k, v] of Object.entries(u)) {
      if (v === null) delete merged[k];
      else merged[k] = v;
    }
    next[u.id] = merged as unknown as Target;
  }
  for (const id of rm) delete next[id];
  return next;
}

/** 공유 객체 변경분 적용. 삭제는 지우고, 나머지는 서버 판으로 바꾼다. */
export function applyObjects(prev: Objects, items: (SharedObject | { id: string; deleted: true })[]): Objects {
  const next = { ...prev };
  for (const it of items) {
    if (!it || !it.id) continue;
    if ('deleted' in it && it.deleted) delete next[it.id];
    else if (isObject(it)) next[it.id] = it as SharedObject;
  }
  return next;
}

/** data 가 없는 항목(서버 응답 등)은 공유 객체가 아니다 — 지도에 올리면 화면이 죽는다 */
function isObject(o: unknown): o is SharedObject {
  return !!o && typeof o === 'object' && !!(o as SharedObject).data && typeof (o as SharedObject).data === 'object';
}

function cleanObjects(objs: Objects): Objects {
  const out: Objects = {};
  for (const [k, v] of Object.entries(objs || {})) if (isObject(v)) out[k] = v;
  return out;
}

export interface PosReport { lat: number; lon: number; accuracy?: number | null; heading?: number | null; speed?: number | null; symbol?: string | null; state?: string | null }

/**
 * 게이트웨이 실시간 연결.
 *  - ATHENA 표적: snapshot → delta
 *  - 팀 공유: 접속하면 단말이 가진 마지막 seq 를 보내(sync) 빠진 것만 받는다. 공유 객체는 단말에 저장해
 *    통신이 끊겨도 마지막 상황을 보여 준다.
 * 끊기면 점점 간격을 늘려 다시 붙는다. 토큰이 무효면(4401) onUnauthorized 를 부른다.
 */
export function useLink(token: string, userId: string, onUnauthorized: () => void) {
  const [targets, setTargets] = useState<Targets>({});
  const [objects, setObjects] = useState<Objects>({});
  const [positions, setPositions] = useState<Positions>({});
  const [link, setLink] = useState<LinkState>({
    online: false, athena: null, alertLevel: null, lastMessageAt: 0, bytes: 0, profile: savedProfile(),
  });
  const wsRef = useRef<WebSocket | null>(null);
  const profileRef = useRef<Profile>(link.profile);
  const seqRef = useRef(0);
  const objectsRef = useRef<Objects>({});
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  const cacheKey = `objs:${userId}`;

  // 단말에 저장해 둔 공유 상황을 먼저 띄운다
  const cacheReady = useRef<Promise<void> | null>(null);
  if (!cacheReady.current) {
    cacheReady.current = kvGet<{ seq: number; objects: Objects }>(cacheKey).then(c => {
      if (c && seqRef.current === 0) {
        seqRef.current = c.seq;
        objectsRef.current = cleanObjects(c.objects);
        setObjects(objectsRef.current);
      }
    });
  }

  const saveTimer = useRef<number | undefined>(undefined);
  const persist = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      const clean: Objects = {};
      for (const [k, v] of Object.entries(objectsRef.current)) if (!v.pending) clean[k] = v;
      kvSet(cacheKey, { seq: seqRef.current, objects: clean });
    }, 800);
  }, [cacheKey]);

  const setObjs = useCallback((fn: (o: Objects) => Objects) => {
    objectsRef.current = fn(objectsRef.current);
    setObjects(objectsRef.current);
    persist();
  }, [persist]);

  useEffect(() => {
    let stopped = false;
    let retry = 0;
    let timer: number | undefined;

    const connect = () => {
      if (stopped) return;
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
      wsRef.current = ws;
      ws.onopen = () => ws.send(JSON.stringify({ op: 'auth', token, profile: profileRef.current }));
      ws.onmessage = ev => {
        const size = typeof ev.data === 'string' ? ev.data.length : 0;
        let msg: { op?: string; [k: string]: unknown };
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        retry = 0;
        setLink(l => ({ ...l, online: true, lastMessageAt: Date.now(), bytes: l.bytes + size }));
        switch (msg.op) {
          case 'hello':
            cacheReady.current!.then(() => {
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: 'sync', since: seqRef.current }));
            });
            break;
          case 'snapshot': {
            const all: Targets = {};
            for (const t of msg.targets as Target[]) all[t.id] = t;
            setTargets(all);
            break;
          }
          case 'delta':
            setTargets(prev => applyDelta(prev, msg.upd as Partial<Target>[], msg.rm as string[]));
            break;
          case 'status': {
            const a = msg.athena as { connected: boolean; alert_level: string | null };
            setLink(l => ({ ...l, athena: a.connected, alertLevel: a.alert_level }));
            break;
          }
          case 'objs':
            seqRef.current = Math.max(seqRef.current, Number(msg.seq) || 0);
            setObjs(o => applyObjects(o, msg.items as SharedObject[]));
            break;
          case 'pos':
            setPositions(prev => {
              const next = { ...prev };
              for (const p of msg.list as Position[]) next[p.user_id] = p;
              return next;
            });
            break;
        }
      };
      ws.onclose = ev => {
        if (wsRef.current === ws) wsRef.current = null;
        setLink(l => ({ ...l, online: false }));
        if (stopped) return;
        if (ev.code === 4401) {
          unauthorized.current();
          return;
        }
        const delay = Math.min(30_000, 1000 * 2 ** retry++);
        timer = window.setTimeout(connect, delay);
      };
    };

    // 망이 돌아오거나 화면이 다시 켜지면 기다리지 않고 바로 붙는다
    const reconnectNow = () => {
      if (stopped || wsRef.current) return;
      window.clearTimeout(timer);
      retry = 0;
      connect();
    };
    const onVisible = () => document.visibilityState === 'visible' && reconnectNow();
    window.addEventListener('online', reconnectNow);
    document.addEventListener('visibilitychange', onVisible);
    connect();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.removeEventListener('online', reconnectNow);
      document.removeEventListener('visibilitychange', onVisible);
      wsRef.current?.close();
    };
  }, [token, setObjs]);

  const setProfile = useCallback((profile: Profile) => {
    profileRef.current = profile;
    try { localStorage.setItem(PROFILE_KEY, profile); } catch { /* 무시 */ }
    setLink(l => ({ ...l, profile }));
    if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify({ op: 'profile', value: profile }));
  }, []);

  /** 내 위치 보고 (연결돼 있을 때만 — 지난 위치는 다시 보낼 가치가 없다) */
  const sendPos = useCallback((p: PosReport) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ op: 'pos', ...p }));
      return true;
    }
    return false;
  }, []);

  /** 내 변경을 서버 응답 전에 먼저 화면에 반영 (보낼 함이 보내면 서버 판으로 바뀐다) */
  const applyLocal = useCallback((obj: SharedObject | { id: string; deleted: true }) => {
    setObjs(o => applyObjects(o, [obj as SharedObject]));
  }, [setObjs]);

  return { targets, objects, positions, link, setProfile, sendPos, applyLocal };
}
