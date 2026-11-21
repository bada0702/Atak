import type { SessionInfo } from './types';

const KEY = 'athena_mobile_session';

/**
 * 관리자 대시보드 안(iframe, /?embed=admin)에서 열렸는가. 이때는 관리자 탭의 세션(sessionStorage)을 그대로 쓰고
 * 이 PC 의 단말 세션(localStorage)은 건드리지 않는다. 같은 출처의 iframe 은 부모 탭과 sessionStorage 를 같이 쓴다.
 */
export const EMBED_ADMIN = typeof location !== 'undefined' && new URLSearchParams(location.search).get('embed') === 'admin';
const ADMIN_KEY = 'athena_admin_session';

export function loadSession(): SessionInfo | null {
  try {
    const raw = EMBED_ADMIN ? sessionStorage.getItem(ADMIN_KEY) : localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as SessionInfo) : null;
  } catch {
    return null;
  }
}

export function saveSession(s: SessionInfo | null): void {
  if (EMBED_ADMIN) {
    // 로그아웃은 관리자 화면이 한다 (대시보드 전체가 로그아웃된다)
    try { if (s) sessionStorage.setItem(ADMIN_KEY, JSON.stringify(s)); } catch { /* 무시 */ }
    if (!s) window.parent?.postMessage({ type: 'atak-logout' }, location.origin);
    return;
  }
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
  } catch { /* 저장 불가 환경 — 이번 실행 동안만 유지 */ }
  if (s) touchOffline(s);
}

/*
 * 오프라인 로그인: 온라인 로그인에 성공한 계정만, 이 단말에서 같은 아이디·비밀번호로 다시 들어올 수 있다.
 * 비밀번호는 저장하지 않고 PBKDF2 검증값(계정마다 다른 salt)만 둔다. 로그아웃해도 남긴다.
 * 서버가 세션을 거부(토큰 폐기·비밀번호 변경 등)하면 forgetOffline 으로 지운다.
 */
const OFFLINE_KEY = 'athena_mobile_offline';
const ITER = 150_000;
type OfflineEntry = { salt: string; hash: string; session: SessionInfo };

function offlineAll(): Record<string, OfflineEntry> {
  try { return JSON.parse(localStorage.getItem(OFFLINE_KEY) || '{}') || {}; } catch { return {}; }
}
function offlineSave(all: Record<string, OfflineEntry>): void {
  try { localStorage.setItem(OFFLINE_KEY, JSON.stringify(all)); } catch { /* 저장 불가 — 오프라인 로그인만 못 한다 */ }
}
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)));
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function derive(password: string, salt: Uint8Array<ArrayBuffer>): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  return b64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITER }, key, 256));
}

/** 온라인 로그인 성공 직후 부른다. 보안 연결(https)이 아니면 crypto.subtle 이 없어 기억하지 못한다. */
export async function rememberOffline(username: string, password: string, s: SessionInfo): Promise<void> {
  if (!globalThis.crypto?.subtle) return;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const all = offlineAll();
  all[username.toLowerCase()] = { salt: b64(salt), hash: await derive(password, salt), session: s };
  offlineSave(all);
}

/** 오프라인 확인. 맞으면 마지막 세션, 아니면 오류 */
export async function offlineLogin(username: string, password: string): Promise<SessionInfo> {
  const e = offlineAll()[username.toLowerCase()];
  if (!e || !globalThis.crypto?.subtle) {
    throw new ApiError('서버에 연결할 수 없습니다. 오프라인에서는 이 단말에서 로그인한 적 있는 계정만 접속할 수 있습니다.', 0);
  }
  if (await derive(password, unb64(e.salt)) !== e.hash) throw new ApiError('아이디 또는 비밀번호가 틀립니다 (오프라인 확인)', 401);
  return e.session;
}

/** 서버가 세션을 거부하면 그 사용자의 오프라인 로그인을 지운다 */
export function forgetOffline(userId: string): void {
  const all = offlineAll();
  for (const [k, e] of Object.entries(all)) if (e.session.user.id === userId) delete all[k];
  offlineSave(all);
}

/** 세션이 바뀌면(개인 정보 수정·새로 받은 정보) 보관한 세션도 최신으로 */
function touchOffline(s: SessionInfo): void {
  const all = offlineAll();
  let changed = false;
  for (const e of Object.values(all)) if (e.session.user.id === s.user.id) { e.session = s; changed = true; }
  if (changed) offlineSave(all);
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

/** 토큰에 들어 있는 만료 시각(ms). 읽지 못하면 null */
export function tokenExpiry(token: string): number | null {
  try {
    const body = token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
    const exp = JSON.parse(atob(body + '='.repeat((4 - (body.length % 4)) % 4))).exp;
    return typeof exp === 'number' ? exp * 1000 : null;
  } catch {
    return null;
  }
}

/** 토큰 갱신: 아직 유효한 토큰으로 서버에 설정된 유효기간의 새 토큰과 최신 세션 정보를 받는다 */
export async function refreshToken(token: string): Promise<SessionInfo> {
  let res: Response;
  try {
    res = await fetch('/api/auth/refresh', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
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
