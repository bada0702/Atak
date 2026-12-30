import { useEffect, useState } from 'react';
import type { Profile } from './types';

// 게이트웨이가 중계하는 ATHENA 읽기 전용 정보 (/api/athena/*)

export interface OrderLog { at: string; status: string; actor: string; note: string }
export interface Order {
  id: string;
  status: string;
  created: string;
  assignee: { id: string; tn?: string; name?: string; type?: string } | null;
  target: { id: string; tn?: string; name?: string; type?: string } | null;
  incident_id: string | null;
  task: string;
  roe: string | null;
  source: string;
  log: OrderLog[];
}

export interface IncidentEvent { at: string; kind: string; actor: string; text: string }
export interface Incident {
  id: string;
  created: string;
  updated?: string;
  stage: string;
  priority: string;
  title: string;
  summary: string;
  plan: string;
  result: string;
  targets: { id: string; tn?: string; name?: string; status?: string; type?: string }[];
  timeline: IncidentEvent[];
}

export interface EnvValues {
  live: boolean;
  error?: string;
  observed?: string;
  hs?: number;
  period?: number;
  wind_ms?: number;
  wind_kts?: number;
  wind_dir?: number;
  wind_cardinal?: string;
  visibility_km?: number;
  sst?: number | null;
  air_temp?: number | null;
  humidity?: number;
  sea_state?: number;
  forecast?: { time: string; hs: number | null; wind_ms: number | null; visibility_km: number | null; air_temp?: number | null }[];
  impacts?: { level: string; text: string }[];
}
export interface Environment { observed: string; source: string; points: { id: string; name: string; kind: string; env: EnvValues }[] }

export interface Channel { id: string; name: string; status: string; participant_count: number; created_at: string; freq?: string }
export interface ChannelMessage { id?: number | string; user_name?: string; message_text?: string; file_name?: string | null; timestamp?: string; audio_url?: string | null; audio_duration?: number; is_emergency?: boolean }

export interface UnitInfo { id: string; name: string; echelon: string; echelon_ko: string; callsign: string | null; parent_id: string | null }
export interface Units { chain: UnitInfo[]; children: UnitInfo[]; siblings: UnitInfo[]; all?: UnitInfo[]; echelons?: Record<string, string> }

interface State<T> { data: T | null; error: string | null; loading: boolean; at: number }

/** 게이트웨이 GET 을 주기적으로 읽는다. MeshCore 프로파일이면 간격을 늘린다. 실패해도 마지막 값은 유지한다. */
export function useGateway<T>(path: string | null, token: string, profile: Profile, lteMs = 20_000): State<T> {
  const [state, setState] = useState<State<T>>({ data: null, error: null, loading: !!path, at: 0 });
  useEffect(() => {
    if (!path) return;
    let stopped = false;
    let timer: number | undefined;
    const load = async () => {
      try {
        const res = await fetch(path, { headers: { Authorization: `Bearer ${token}` } });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(typeof body?.detail === 'string' ? body.detail : `HTTP ${res.status}`);
        if (!stopped) setState({ data: body as T, error: null, loading: false, at: Date.now() });
      } catch (e) {
        if (!stopped) setState(s => ({ ...s, error: e instanceof Error ? e.message : String(e), loading: false }));
      }
      if (!stopped) timer = window.setTimeout(load, profile === 'sat' ? lteMs * 3 : lteMs);
    };
    load();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [path, token, profile, lteMs]);
  return state;
}

export const ORDER_STATE: Record<string, { ko: string; tone: string; rank: number }> = {
  executing: { ko: '수행 중', tone: 'live', rank: 0 },
  acknowledged: { ko: '접수', tone: 'next', rank: 1 },
  issued: { ko: '하달', tone: 'order', rank: 2 },
  done: { ko: '완료', tone: 'done', rank: 3 },
  cancelled: { ko: '취소', tone: 'off', rank: 4 },
};

export const STAGE_KO: Record<string, string> = {
  detect: '탐지', assess: '평가', plan: '대응 계획', decide: '결심', act: '대응', closed: '종결', review: '사후 검토',
};

/** "2026-11-07T17:32:39+09:00" → "11/07 17:32" (같은 날이면 시각만) */
export function shortTime(text?: string, now = Date.now()): string {
  if (!text) return '--';
  const d = new Date(text);
  if (Number.isNaN(d.getTime())) return text;
  const hm = `${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return hm;
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${hm}`;
}
