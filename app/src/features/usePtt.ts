import { useCallback, useEffect, useRef, useState } from 'react';
import type { PttSpeaker } from '../types';
import { onPttEvent, PttRx, PttTx, PTT_SAMPLE_RATE, type PttServerMsg } from './ptt';

type Tone = 'ok' | 'warn' | 'bad' | 'info';

export interface PttUi {
  supported: boolean;
  netId: string; netName: string;
  setNetId(id: string, name?: string): void;
  /** startedAt = Date.now() 기준 로컬 시각 */
  tx: { net_id: string; startedAt: number } | null;
  /** ptt_start 를 보내고 ptt_ok 를 기다리는 중 */
  starting: boolean;
  floors: Record<string, { speaker: PttSpeaker; started_at: number }>;
  muted: boolean; setMuted(v: boolean): void;
  /** 무전 기록(msg+WAV)을 교신에 남기기 */
  record: boolean; setRecord(v: boolean): void;
  audioLocked: boolean;
  unlock(): Promise<void>;
  start(netId?: string): boolean;
  stop(): void;
}

const K_NET = 'athena_ptt_net';
const K_NAME = 'athena_ptt_net_name';
const K_MUTED = 'athena_ptt_muted';
const K_REC = 'athena_ptt_record';

const load = (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } };
const save = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* 무시 */ } };

function defaultName(id: string, saved: string | null): string {
  if (id === 'all') return '전체망';
  if (id.startsWith('unit:')) return saved || '내 제대 지휘망';
  return saved || '비밀망';
}

type Floors = PttUi['floors'];

export function usePtt(o: {
  send: (payload: Record<string, unknown>) => boolean; online: boolean;
  me: { id: string; unit_id: string }; toast(text: string, tone?: Tone): void;
}): PttUi {
  const [netId, setNetIdState] = useState(() => load(K_NET) || 'all');
  const [netName, setNetName] = useState(() => defaultName(load(K_NET) || 'all', load(K_NAME)));
  const [tx, setTx] = useState<PttUi['tx']>(null);
  const [starting, setStarting] = useState(false);
  const [floors, setFloors] = useState<Floors>({});
  const [muted, setMutedState] = useState(() => load(K_MUTED) === '1');
  const [record, setRecordState] = useState(() => load(K_REC) === '1');
  const [audioLocked, setAudioLocked] = useState(true);

  const supported = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia
    && (typeof AudioContext !== 'undefined' || !!(globalThis as { webkitAudioContext?: unknown }).webkitAudioContext);

  const rxRef = useRef<PttRx | null>(null);
  const txCapRef = useRef<PttTx | null>(null);
  if (!rxRef.current) rxRef.current = new PttRx();
  if (!txCapRef.current) txCapRef.current = new PttTx();
  const pendingRef = useRef<{ netId: string; stopRequested: boolean } | null>(null);
  const txWantedRef = useRef(false);
  const txRef = useRef<PttUi['tx']>(null);
  const floorsRef = useRef<Floors>({});
  const recordRef = useRef(record);
  const mutedRef = useRef(muted);
  const optRef = useRef(o);
  optRef.current = o;
  const lastErr = useRef({ key: '', at: 0 });

  const setTxBoth = (v: PttUi['tx']) => { txRef.current = v; setTx(v); };
  const setFloorsBoth = (f: Floors) => { floorsRef.current = f; setFloors(f); };

  // 수신기: 잠김 동기화 + 첫 제스처에서 잠금 해제 시도
  useEffect(() => {
    const rx = rxRef.current!;
    rx.setMuted(mutedRef.current);
    rx.onLockChange = setAudioLocked;
    const first = () => { void rx.unlock().then(() => setAudioLocked(rx.locked)); };
    document.addEventListener('pointerdown', first, { once: true });
    document.addEventListener('keydown', first, { once: true });
    return () => {
      document.removeEventListener('pointerdown', first);
      document.removeEventListener('keydown', first);
      rx.onLockChange = undefined;
    };
  }, []);

  useEffect(() => {
    const rx = rxRef.current!;
    const cap = txCapRef.current!;
    const me = () => optRef.current.me;
    const send = (p: Record<string, unknown>) => optRef.current.send(p);
    const toast = (t: string, tone: Tone) => optRef.current.toast(t, tone);

    const stopCapture = (flush = true) => { txWantedRef.current = false; cap.stop(flush); };

    const handle = (m: PttServerMsg) => {
      switch (m.op) {
        case 'ptt_ok': {
          const p = pendingRef.current;
          if (!p || p.netId !== m.net_id) {
            // 요청한 적 없는 승인: 서버 잠금만 풀어 준다
            if (!txRef.current) send({ op: 'ptt_stop', net_id: m.net_id });
            return;
          }
          pendingRef.current = null;
          setStarting(false);
          if (p.stopRequested) { send({ op: 'ptt_stop', net_id: m.net_id }); txWantedRef.current = false; return; }
          setTxBoth({ net_id: m.net_id, startedAt: Date.now() });
          cap.start(b64 => { send({ op: 'ptt_audio', net_id: m.net_id, data: b64 }); }).then(() => {
            if (!txWantedRef.current) {
              cap.stop();
              if (txRef.current?.net_id === m.net_id) { send({ op: 'ptt_stop', net_id: m.net_id }); setTxBoth(null); }
            }
          }, () => {
            cap.stop();
            txWantedRef.current = false;
            send({ op: 'ptt_stop', net_id: m.net_id });
            setTxBoth(null);
            toast('마이크를 쓸 수 없습니다 (권한 확인)', 'bad');
          });
          return;
        }
        case 'ptt_busy': {
          if (pendingRef.current?.netId === m.net_id) { pendingRef.current = null; txWantedRef.current = false; setStarting(false); }
          setFloorsBoth({ ...floorsRef.current, [m.net_id]: { speaker: m.speaker, started_at: m.started_at } });
          toast(`${m.speaker.callsign || m.speaker.display_name} 송신 중입니다`, 'warn');
          return;
        }
        case 'ptt_state': {
          const prev = floorsRef.current[m.net_id]?.speaker;
          const mine = me().id;
          if (m.state === 'tx' && m.speaker) {
            setFloorsBoth({ ...floorsRef.current, [m.net_id]: { speaker: m.speaker, started_at: m.started_at ?? Date.now() } });
            if (m.speaker.user_id !== mine && prev?.user_id !== m.speaker.user_id) rx.beep('start');
          } else {
            const { [m.net_id]: _gone, ...rest } = floorsRef.current;
            setFloorsBoth(rest);
            if (prev && prev.user_id !== mine) { rx.beep('end'); rx.stopAll(); }
            if (prev?.user_id === mine && txRef.current?.net_id === m.net_id) {
              stopCapture(false);  // 서버가 이미 잠금을 풀었다 — 남은 청크를 보내지 않는다
              setTxBoth(null);
              if (m.reason === 'timeout') toast('무전 송신 시간(60초)이 되어 종료되었습니다', 'warn');
            }
          }
          return;
        }
        case 'ptt_audio': {
          if (m.from.user_id === me().id) return;
          rx.playChunk(m.data);
          if (!floorsRef.current[m.net_id]) {
            setFloorsBoth({ ...floorsRef.current, [m.net_id]: { speaker: m.from, started_at: m.at } });
          }
          return;
        }
        case 'ptt_error': {
          if (m.net_id && pendingRef.current?.netId === m.net_id) { pendingRef.current = null; txWantedRef.current = false; setStarting(false); }
          if (m.net_id && ['not_speaker', 'forbidden', 'bad_net'].includes(m.code) && txRef.current?.net_id === m.net_id) {
            stopCapture(false);
            setTxBoth(null);
          }
          const key = `${m.code}:${m.net_id || ''}`;
          const now = Date.now();
          if (lastErr.current.key === key && now - lastErr.current.at < 1500) return;
          lastErr.current = { key, at: now };
          toast(m.message || m.code, 'warn');
          return;
        }
        case 'ptt_floors': {
          const next: Floors = {};
          for (const it of m.items) next[it.net_id] = { speaker: it.speaker, started_at: it.started_at };
          setFloorsBoth(next);
          return;
        }
        case 'ptt_disconnected':
          stopCapture(false);
          pendingRef.current = null;
          setStarting(false);
          setTxBoth(null);
          setFloorsBoth({});
          rx.stopAll();
          return;
      }
    };

    const off = onPttEvent(handle);
    return () => {
      off();
      cap.stop();
      rx.close();
    };
  }, []);

  const start = useCallback((id?: string): boolean => {
    if (txRef.current || pendingRef.current) return true;
    const target = id || netId;
    const ok = optRef.current.send({ op: 'ptt_start', net_id: target, codec: 'pcm16le', sample_rate: PTT_SAMPLE_RATE, record: recordRef.current });
    if (!ok) { optRef.current.toast('연결이 없어 무전을 보낼 수 없습니다', 'warn'); return false; }
    pendingRef.current = { netId: target, stopRequested: false };
    txWantedRef.current = true;
    setStarting(true);
    void rxRef.current!.unlock();
    return true;
  }, [netId]);

  const stop = useCallback(() => {
    const p = pendingRef.current;
    if (p) { p.stopRequested = true; txWantedRef.current = false; return; }
    const t = txRef.current;
    if (!t) return;
    txWantedRef.current = false;
    txCapRef.current!.stop();
    optRef.current.send({ op: 'ptt_stop', net_id: t.net_id });
    setTxBoth(null);
  }, []);

  const setNetId = useCallback((id: string, name?: string) => {
    if (txRef.current || pendingRef.current) return; // 송신 중에는 교신망을 바꾸지 않는다
    const nm = name || defaultName(id, null);
    setNetIdState(id); setNetName(nm);
    save(K_NET, id); save(K_NAME, nm);
  }, []);

  const setMuted = useCallback((v: boolean) => {
    mutedRef.current = v; setMutedState(v); save(K_MUTED, v ? '1' : '0');
    rxRef.current!.setMuted(v);
  }, []);
  const setRecord = useCallback((v: boolean) => {
    recordRef.current = v; setRecordState(v); save(K_REC, v ? '1' : '0');
  }, []);
  const unlock = useCallback(async () => {
    await rxRef.current!.unlock();
    setAudioLocked(rxRef.current!.locked);
  }, []);

  return { supported, netId, netName, setNetId, tx, starting, floors, muted, setMuted, record, setRecord, audioLocked, unlock, start, stop };
}
