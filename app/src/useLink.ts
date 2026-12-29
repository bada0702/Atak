import { useCallback, useEffect, useRef, useState } from 'react';
import { kvGet, kvSet, outboxAll } from './core/idb';
import type { LinkState, Position, Profile, SharedObject, Target, UavSortie } from './types';
import { EMBED_ADMIN } from './session';
import { isNative, postPosNative } from './native';
import { emitPttEvent, isPttOp, type PttServerMsg } from './features/ptt';
import { LinkRouter, PING_INTERVAL_MS } from './core/meshcore/linkRouter';
import { meshService } from './core/meshcore/meshService';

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

export interface PosReport { lat: number; lon: number; accuracy?: number | null; heading?: number | null; speed?: number | null; alt?: number | null; symbol?: string | null; state?: string | null }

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
  const [uavs, setUavs] = useState<UavSortie[]>([]);
  // linkRouter: LTE 헬스체크·LoRa 폴백 상태기계 (MeshCore 미설정이면 LTE 동작 그대로, 단절 시 OFF 표시)
  const routerRef = useRef<LinkRouter | null>(null);
  if (!routerRef.current) {
    let storage: Storage | null = null;
    try { storage = window.sessionStorage; } catch { storage = null; }
    routerRef.current = new LinkRouter({ storage });
  }
  const router = routerRef.current;
  const [link, setLink] = useState<LinkState>({
    online: false, athena: null, alertLevel: null, lastMessageAt: 0, bytes: 0, profile: savedProfile(),
    mode: router.currentMode, linkMode: router.currentMode, meshConnected: false, meshBandOk: null, meshQueueLen: 0,
    mesh: {
      configured: false, connecting: false, connected: false, ready: false, deviceName: null, channelIdx: 1, channelName: null,
      bandOk: null, bandWarning: null, batteryPct: null, snrDb: null, hops: null, autoReconnect: true, reconnectAttempts: 0, lastError: null,
    },
    lastPongAt: 0, lteUnstable: false, flapHold: false,
  });
  const wsRef = useRef<WebSocket | null>(null);

  // linkRouter 상태 → link
  useEffect(() => {
    const apply = () => {
      const rs = router.getState();
      setLink(l => (l.mode === rs.mode && l.linkMode === rs.mode && l.meshConnected === rs.meshConnected
        && l.meshBandOk === rs.meshBandOk && l.lteUnstable === rs.unstable && l.flapHold === rs.flapHold
        && l.lastPongAt === rs.lastPongAt) ? l : ({
        ...l, mode: rs.mode, linkMode: rs.mode, meshConnected: rs.meshConnected, meshBandOk: rs.meshBandOk,
        lastPongAt: rs.lastPongAt, lteUnstable: rs.unstable, flapHold: rs.flapHold,
      }));
    };
    apply();
    return router.subscribe(apply);
  }, [router]);

  // MeshCore 상태 → link.mesh (기본값: 미설정·미연결)
  useEffect(() => {
    meshService.attachRouter(router);
    const apply = () => {
      const s = meshService.getSnapshot().status;
      setLink(l => ({
        ...l, meshConnected: s.ready, meshBandOk: s.bandOk, meshQueueLen: s.queueLen,
        mesh: {
          configured: s.configured, connecting: s.connecting, connected: s.connected, ready: s.ready,
          deviceName: s.deviceName, channelIdx: s.channelIdx, channelName: s.channelName,
          bandOk: s.bandOk, bandWarning: s.bandWarning, batteryPct: s.batteryPct, snrDb: s.snrDb, hops: s.hops,
          autoReconnect: s.autoReconnect, reconnectAttempts: s.reconnectAttempts, lastError: s.lastError,
        },
      }));
    };
    apply();
    const unsub = meshService.subscribe(apply);
    return () => { unsub(); meshService.attachRouter(null); };
  }, [router]);
  const profileRef = useRef<Profile>(link.profile);
  const seqRef = useRef(0);
  const objectsRef = useRef<Objects>({});
  // 전체 다시 받기 중이면 받은 객체를 여기 모았다가 마지막 묶음에서 캐시를 통째로 바꾼다
  const fullRef = useRef<Objects | null>(null);
  const [syncing, setSyncing] = useState(false);
  const unauthorized = useRef(onUnauthorized);
  unauthorized.current = onUnauthorized;
  const cacheKey = `objs:${userId}`;

  // 단말에 저장해 둔 공유 상황을 먼저 띄운다
  const cacheReady = useRef<Promise<void> | null>(null);
  if (!cacheReady.current) {
    cacheReady.current = Promise.all([kvGet<{ seq: number; objects: Objects }>(cacheKey), outboxAll<{ key: string; path: string }>()]).then(([c, box]) => {
      if (c && seqRef.current === 0) {
        seqRef.current = c.seq;
        // 아직 안 보낸 객체는 보낼 함에 그 객체 건이 남아 있을 때만 살린다 (거절·폐기된 것은 버린다)
        const queued = (id: string) => { const base = `/api/objects/${encodeURIComponent(id)}`; return box.some(e => e.path === base || e.path?.startsWith(`${base}/`)); };
        const objs = cleanObjects(c.objects);
        for (const [k, v] of Object.entries(objs)) if (v.pending && !queued(k)) delete objs[k];
        objectsRef.current = objs;
        setObjects(objectsRef.current);
      }
    });
  }

  const saveTimer = useRef<number | undefined>(undefined);
  const persist = useCallback(() => {
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      const clean: Objects = {};
      // 오프라인에서 만든(아직 안 보낸) 객체도 저장한다 — 다시 열어도 지도에 남게.
      // 단, 단말 안 임시 주소(blob:)인 첨부는 다시 열면 깨지므로 빼고 썸네일만 남긴다
      for (const [k, v] of Object.entries(objectsRef.current)) {
        if (v.pending && v.data.file?.url?.startsWith('blob:')) {
          const { file: _f, ...data } = v.data;
          clean[k] = { ...v, data };
        } else clean[k] = v;
      }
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
    let lastPingAt = 0;

    const connect = () => {
      if (stopped) return;
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
      wsRef.current = ws;
      // 관리자 대시보드 안에서는 작전구역과 상관없이 ATHENA 표적 전부를 받는다 (서버가 관리자 계정만 허용)
      ws.onopen = () => {
        retry = 0;
        lastPingAt = 0;
        router.noteLteOpen();
        ws.send(JSON.stringify({ op: 'auth', token, profile: profileRef.current, ...(EMBED_ADMIN ? { all: true } : {}) }));
      };
      ws.onmessage = ev => {
        const size = typeof ev.data === 'string' ? ev.data.length : 0;
        let msg: { op?: string; [k: string]: unknown };
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        retry = 0;
        // pong 이든 다른 메시지든 WS 수신이 있으면 LTE 살아 있음 (설계 4.1)
        router.notePong();
        lastPingAt = 0;
        setLink(l => ({ ...l, online: true, lastMessageAt: Date.now(), bytes: l.bytes + size }));
        if (isPttOp(msg.op)) { emitPttEvent(msg as unknown as PttServerMsg); return; }
        switch (msg.op) {
          case 'hello':
            cacheReady.current!.then(() => {
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ op: 'sync', since: seqRef.current }));
            });
            ws.send(JSON.stringify({ op: 'ptt_sync' }));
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
            if (fullRef.current) {
              fullRef.current = applyObjects(fullRef.current, msg.items as SharedObject[]);
              if (msg.more) break;
              // 서버에 없는 객체(서버 DB 교체 등으로 어긋난 캐시)는 버리고, 아직 안 보낸 내 변경만 남긴다
              const full = fullRef.current;
              fullRef.current = null;
              seqRef.current = Number(msg.seq) || 0;
              setObjs(o => {
                const next = { ...full };
                for (const [k, v] of Object.entries(o)) if (v.pending) next[k] = v;
                return next;
              });
              setSyncing(false);
              break;
            }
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
          case 'uav':
            setUavs(msg.list as UavSortie[]);
            break;
        }
      };
      ws.onclose = ev => {
        if (wsRef.current === ws) wsRef.current = null;
        fullRef.current = null;
        setSyncing(false);
        setLink(l => ({ ...l, online: false }));
        emitPttEvent({ op: 'ptt_disconnected' });
        if (stopped) return;
        if (ev.code === 4401) {
          // 토큰 만료·폐기는 링크 단절이 아니다 (재로그인 경로)
          unauthorized.current();
          return;
        }
        // WS 종료 = 즉시 LTE 단절 → LoRa(연결돼 있으면) / OFF
        router.noteLteDown(Date.now(), `ws-close:${ev.code}`);
        const base = Math.min(30_000, 1000 * 2 ** retry++);
        // 핑퐁 방지 구간에서는 재시도 간격을 60초로 고정 (설계 4.2)
        const rs = router.getState();
        const delay = rs.flapWindowCount >= 3 ? Math.max(base, rs.retryIntervalMs) : base;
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
    const onOffline = () => router.noteLteDown(Date.now(), 'navigator-offline');
    window.addEventListener('online', reconnectNow);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisible);
    connect();

    // LTE 헬스체크: 5초마다 {"op":"ping"} — 지난 ping 이후 아무 수신이 없으면 1회 무응답
    // (화면 꺼짐 + 네이티브 HTTP 모드에서는 WS 핑을 건너뛴다 — postPosNative 결과가 헬스 신호)
    const pingTimer = window.setInterval(() => {
      const ws = wsRef.current;
      if (ws?.readyState !== WebSocket.OPEN) return;
      if (isNative && document.hidden) return;
      if (lastPingAt !== 0 && router.getState().lastPongAt < lastPingAt) router.noteLteMiss();
      lastPingAt = Date.now();
      ws.send(JSON.stringify({ op: 'ping', t: lastPingAt }));
    }, PING_INTERVAL_MS);

    return () => {
      stopped = true;
      window.clearTimeout(timer);
      window.clearInterval(pingTimer);
      window.removeEventListener('online', reconnectNow);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisible);
      wsRef.current?.close();
    };
  }, [token, setObjs, router]);

  const setProfile = useCallback((profile: Profile) => {
    profileRef.current = profile;
    try { localStorage.setItem(PROFILE_KEY, profile); } catch { /* 무시 */ }
    setLink(l => ({ ...l, profile }));
    if (wsRef.current?.readyState === WebSocket.OPEN) wsRef.current.send(JSON.stringify({ op: 'profile', value: profile }));
  }, []);

  /**
   * 내 위치 보고 (연결돼 있을 때만 — 지난 위치는 다시 보낼 가치가 없다).
   * 앱 백그라운드 전송은 결과를 나중에 알 수 있으므로 Promise 로 돌려준다.
   */
  const sendPos = useCallback((p: PosReport): boolean | Promise<boolean> => {
    // LTE 가 끊긴 상태(linkRouter: lora/bridge/offline)면 MeshCore 0x01 위치 보고로 보낸다
    if (router.currentMode !== 'lte') {
      return meshService.sendPosition(p);
    }
    // 앱이 뒤로 가 있으면 WebSocket 이 묶이므로 네이티브 HTTP 로 보낸다
    if (isNative && document.hidden) {
      return postPosNative(token, p).then(status => {
        if (status === 401) unauthorized.current();
        return status === 200;
      });
    }
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ op: 'pos', ...p }));
      return true;
    }
    return false;
  }, [token, router]);

  /** 내 변경을 서버 응답 전에 먼저 화면에 반영 (보낼 함이 보내면 서버 판으로 바뀐다) */
  const applyLocal = useCallback((obj: SharedObject | { id: string; deleted: true }) => {
    setObjs(o => applyObjects(o, [obj as SharedObject]));
  }, [setObjs]);

  /** 공유 객체·ATHENA 표적을 서버에서 처음부터 다시 받는다 (단말 캐시가 서버와 어긋났을 때) */
  const resync = useCallback(() => {
    const ws = wsRef.current;
    if (ws?.readyState !== WebSocket.OPEN) return false;
    fullRef.current = {};
    setSyncing(true);
    ws.send(JSON.stringify({ op: 'sync', since: 0 }));
    ws.send(JSON.stringify({ op: 'resync' }));
    return true;
  }, []);

  /** 무전(PTT) 제어·음성 청크 전송. 연결이 없으면 false */
  const sendPtt = useCallback((payload: Record<string, unknown>): boolean => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }, []);

  return { targets, objects, positions, uavs, link, setProfile, sendPos, applyLocal, resync, syncing, sendPtt };
}
