import { useEffect, useState } from 'react';
import { ApiError } from '../session';

export { ApiError };

/** 게이트웨이 호출. 실패하면 서버가 준 이유를 담은 ApiError (통신 불가는 status 0) */
export async function api<T = unknown>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  let res: Response;
  try {
    res = await fetch(path, { ...init, headers });
  } catch {
    throw new ApiError('통신 불가', 0);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = typeof body?.detail === 'string' ? body.detail
      : Array.isArray(body?.detail) ? `입력값이 올바르지 않습니다 (${body.detail[0]?.msg ?? ''})` : `HTTP ${res.status}`;
    throw new ApiError(detail, res.status);
  }
  return body as T;
}

/** 단말이 만드는 객체 ID. crypto.randomUUID 는 HTTPS 에서만 되므로 getRandomValues 로 만든다. */
export function newId(prefix = ''): string {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return prefix + Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}

/**
 * 첨부 파일을 로그인 토큰을 붙여 받아 화면에 쓸 주소(blob:)로 바꾼다.
 * 첨부는 로그인한 단말만 받을 수 있어 <img src> 로 바로 쓸 수 없다.
 */
const blobCache = new Map<string, Promise<string>>();
export function useFileUrl(token: string, url: string | undefined | null): string | null {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (!url) { setSrc(null); return; }
    if (url.startsWith('blob:')) { setSrc(url); return; }
    let alive = true;
    let p = blobCache.get(url);
    if (!p) {
      p = fetch(url, { headers: { Authorization: `Bearer ${token}` } })
        .then(r => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
        .then(b => URL.createObjectURL(b));
      p.catch(() => blobCache.delete(url));
      blobCache.set(url, p);
    }
    p.then(u => alive && setSrc(u)).catch(() => alive && setSrc(null));
    return () => { alive = false; };
  }, [token, url]);
  return src;
}

/**
 * 첨부 파일 URL 에 인증 토큰을 덧붙여 <img src> 나 <video src> 에서 직접 스트리밍 가능하도록 변환.
 */
export function fileUrlWithToken(token: string, url: string | undefined | null): string | null {
  if (!url) return null;
  if (url.startsWith('blob:') || url.startsWith('data:')) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}token=${encodeURIComponent(token)}`;
}
