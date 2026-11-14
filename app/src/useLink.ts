import { useCallback, useEffect, useRef, useState } from 'react';
import type { LinkState, Profile, Target } from './types';

type Targets = Record<string, Target>;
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

/**
 * 게이트웨이 실시간 연결. 끊기면 점점 간격을 늘려 다시 붙고, 그동안 마지막 표적은 그대로 둔다.
 * 토큰이 무효면(4401) onUnauthorized 를 부른다.
 */
export function useLink(token: string, onUnauthorized: () => void) {
  const [targets, setTargets] = useState<Targets>({});
  const [link, setLink] = useState<LinkState>({
    online: false, athena: null, alertLevel: null, lastMessageAt: 0, bytes: 0, profile: savedProfile(),
  });
  const wsRef = useRef<WebSocket | null>(null);
  const profileRef = useRef<Profile>(link.profile);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;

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
        if (msg.op === 'snapshot') {
          const all: Targets = {};
          for (const t of msg.targets as Target[]) all[t.id] = t;
          setTargets(all);
        } else if (msg.op === 'delta') {
          setTargets(prev => applyDelta(prev, msg.upd as Partial<Target>[], msg.rm as string[]));
        } else if (msg.op === 'status') {
          const a = msg.athena as { connected: boolean; alert_level: string | null };
          setLink(l => ({ ...l, athena: a.connected, alertLevel: a.alert_level }));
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
  }, [token]);

  const setProfile = useCallback((profile: Profile) => {
    profileRef.current = profile;
    try { localStorage.setItem(PROFILE_KEY, profile); } catch { /* 무시 */ }
    setLink(l => ({ ...l, profile }));
    if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify({ op: 'profile', value: profile }));
  }, []);

  const sendGps = useCallback((data: { lat: number; lon: number; heading?: number | null; speed?: number | null; altitude?: number | null; accuracy?: number | null }) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ op: 'gps', ...data }));
    }
  }, []);

  return { targets, link, setProfile, sendGps };
}
