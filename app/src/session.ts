import type { SessionInfo } from './types';
import { kvDel, kvGet, kvSet, outboxAll, outboxDel } from './core/idb';

const KEY = 'athena_mobile_session';

/**
 * 관리자 대시보드 안(iframe, /?embed=admin)에서 열렸는가. 이때는 관리자 탭의 세션(sessionStorage)을 그대로 쓰고
 * 이 PC 의 단말 세션(localStorage)은 건드리지 않는다. 같은 출처의 iframe 은 부모 탭과 sessionStorage 를 같이 쓴다.
 */
export const EMBED_ADMIN = typeof location !== 'undefined' && new URLSearchParams(location.search).get('embed') === 'admin';
const ADMIN_KEY = 'athena_admin_session';

export function loadSession(): SessionInfo | null {
  purgeLegacyOffline();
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
  if (s) void touchOffline(s);
}

/**
 * 서버 로그아웃: 서버의 token_version 을 올려 발급된 토큰을 즉시 무효로 한다.
 * 오프라인(통신 불가)이면 무시한다 — 토큰을 큐에 남기면 평문 토큰 보관이 되어 오히려 위험하다. 로컬은 호출 쪽에서 지운다.
 */
export async function logoutRemote(token: string): Promise<void> {
  if (!token) return;
  try {
    await fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, keepalive: true });
  } catch { /* 오프라인: 서버 폐기는 다음 로그인·만료로 대신한다 */ }
}

/*
 * 오프라인 로그인: 온라인 로그인에 성공한 계정만, 이 단말에서 같은 아이디·비밀번호로 다시 들어올 수 있다.
 * 비밀번호는 저장하지 않고 PBKDF2 검증값(계정마다 다른 salt)만 둔다.
 * 토큰은 평문으로 두지 않는다 — 이 단말에만 있는 추출 불가 AES-GCM 키(IndexedDB)로 잠근 값만 저장한다.
 * 서버가 세션을 거부(토큰 폐기·비밀번호 변경 등)하면 forgetOffline 으로 지운다.
 */
const OFFLINE_KEY = 'athena_mobile_offline';
const ITER = 150_000;
type Sealed = { iv: string; data: string };
type OfflineSession = Omit<SessionInfo, 'token'>;
type OfflineEntry = { salt: string; hash: string; token?: Sealed; session: OfflineSession };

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

/* 이 단말의 토큰 잠금 키 (추출 불가, IndexedDB 보관). 평문 토큰 대신 암호문만 localStorage 에 둔다. */
const DEVICE_KEY = 'device_token_key';
let deviceKeyCache: CryptoKey | null = null;
async function deviceKey(create: boolean): Promise<CryptoKey | null> {
  if (deviceKeyCache) return deviceKeyCache;
  if (!globalThis.crypto?.subtle) return null;
  try {
    let k = await kvGet<CryptoKey>(DEVICE_KEY);
    if (!k && create) {
      k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await kvSet(DEVICE_KEY, k);
    }
    deviceKeyCache = k || null;
    return deviceKeyCache;
  } catch {
    return null;
  }
}

async function sealToken(token: string, create: boolean): Promise<Sealed | undefined> {
  const key = await deviceKey(create);
  if (!key || !token) return undefined;
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(token));
    return { iv: b64(iv), data: b64(new Uint8Array(ct)) };
  } catch {
    return undefined;
  }
}

async function openToken(sealed: Sealed | undefined): Promise<string | null> {
  if (!sealed) return null;
  const key = await deviceKey(false);
  if (!key) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv) }, key, unb64(sealed.data));
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

/** 예전 버전이 athena_mobile_offline 에 평문 토큰(session.token)을 남긴 항목은 지운다 (다음 온라인 로그인에 다시 저장). */
function purgeLegacyOffline(): void {
  const all = offlineAll();
  let changed = false;
  for (const [k, e] of Object.entries(all)) {
    if (!e || typeof e !== 'object' || !e.session || 'token' in (e.session as unknown as Record<string, unknown>)) {
      delete all[k];
      changed = true;
    }
  }
  if (changed) offlineSave(all);
}

/** 온라인 로그인 성공 직후 부른다. 보안 연결(https)이 아니면 crypto.subtle 이 없어 기억하지 못한다. */
export async function rememberOffline(username: string, password: string, s: SessionInfo): Promise<void> {
  if (!globalThis.crypto?.subtle) return;
  const saltBytes = crypto.getRandomValues(new Uint8Array(16));
  const salt = b64(saltBytes);
  const hash = await derive(password, saltBytes);
  const token = await sealToken(s.token, true);
  const { token: _token, ...rest } = s;
  const all = offlineAll();
  const entry: OfflineEntry = { salt, hash, session: rest };
  if (token) entry.token = token;
  all[username.toLowerCase()] = entry;
  offlineSave(all);
}

/** 오프라인 확인. 맞으면 마지막 세션(토큰은 잠긴 값을 풀어서), 아니면 오류 */
export async function offlineLogin(username: string, password: string): Promise<SessionInfo> {
  const e = offlineAll()[username.toLowerCase()];
  if (!e || !globalThis.crypto?.subtle) {
    throw new ApiError('서버에 연결할 수 없습니다. 오프라인에서는 이 단말에서 로그인한 적 있는 계정만 접속할 수 있습니다.', 0);
  }
  if (await derive(password, unb64(e.salt)) !== e.hash) throw new ApiError('아이디 또는 비밀번호가 틀립니다 (오프라인 확인)', 401);
  const token = await openToken(e.token);
  if (!token) throw new ApiError('이 단말의 오프라인 로그인 정보를 열 수 없습니다. 서버에 연결해 다시 로그인하세요.', 0);
  return { ...e.session, token } as SessionInfo;
}

/** 서버가 세션을 거부하면 그 사용자의 오프라인 로그인을 지운다 */
export function forgetOffline(userId: string): void {
  const all = offlineAll();
  let changed = false;
  for (const [k, e] of Object.entries(all)) {
    if (e?.session?.user?.id === userId) { delete all[k]; changed = true; }
  }
  if (changed) offlineSave(all);
}

/** 로그아웃: 로컬에 남은 오프라인 토큰·공유 캐시·보낼 함을 모두 지운다 (세션은 saveSession(null) 이 지운다) */
export async function clearLocalData(userId: string): Promise<void> {
  forgetOffline(userId);
  try { await kvDel(`objs:${userId}`); } catch { /* 무시 */ }
  try {
    const all = await outboxAll<{ key: string; user?: string }>();
    for (const e of all) if (e.user === userId) await outboxDel(e.key);
  } catch { /* 무시 */ }
}

/** 세션이 바뀌면(개인 정보 수정·토큰 회전·새로 받은 정보) 보관한 세션과 잠긴 토큰도 최신으로 */
async function touchOffline(s: SessionInfo): Promise<void> {
  const targets = Object.entries(offlineAll()).filter(([, e]) => e?.session?.user?.id === s.user.id).map(([k]) => k);
  if (!targets.length) return;
  const sealed = await sealToken(s.token, false);
  // 기다리는 사이 로그아웃으로 지워진 항목은 되살리지 않는다 — 쓰기 직전의 최신 내용을 다시 읽는다
  const all = offlineAll();
  let changed = false;
  for (const k of targets) {
    const e = all[k];
    if (!e?.session || e.session.user?.id !== s.user.id) continue;
    const { token: _token, ...rest } = s;
    e.session = rest;
    if (sealed) e.token = sealed;
    changed = true;
  }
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

/** 토큰 갱신(회전): 아직 유효한 토큰으로 새 토큰을 받는다. 서버가 이전 토큰을 즉시 폐기한다. */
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
