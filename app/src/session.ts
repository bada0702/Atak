import type { SessionInfo } from './types';

const KEY = 'athena_mobile_session';

export function loadSession(): SessionInfo | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as SessionInfo) : null;
  } catch {
    return null;
  }
}

export function saveSession(s: SessionInfo | null): void {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
  } catch { /* 저장 불가 환경 — 이번 실행 동안만 유지 */ }
}

export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

async function parse(res: Response) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(typeof body?.detail === 'string' ? body.detail : `HTTP ${res.status}`, res.status);
  return body;
}

export async function login(username: string, password: string): Promise<SessionInfo> {
  let res: Response;
  try {
    res = await fetch('/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
    });
  } catch {
    throw new ApiError('서버에 연결할 수 없습니다. 통신 상태를 확인하세요.', 0);
  }
  return parse(res);
}

/** 세션 확인. 통신이 끊겨 확인할 수 없으면 기존 세션을 그대로 쓴다 (오프라인 우선). */
export async function refreshSession(s: SessionInfo): Promise<SessionInfo | null> {
  try {
    const res = await fetch('/api/me', { headers: { Authorization: `Bearer ${s.token}` } });
    if (res.status === 401) return null;
    if (!res.ok) return s;
    return { ...s, ...(await res.json()) };
  } catch {
    return s;
  }
}
