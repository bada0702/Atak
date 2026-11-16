/**
 * 보낼 함. 보고·그리기·요청은 먼저 여기 넣고 보낸다. 통신이 끊기면 단말에 남겨 두었다가
 * 망이 돌아오면 순서대로 다시 보낸다. 객체 PUT 은 단말이 만든 ID 라 여러 번 보내도 한 번만 저장된다.
 *
 * 같은 객체에 대한 고치기·지우기는 마지막 것만 남긴다 (key = obj:<id>).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SharedObject } from '../types';
import { api, ApiError } from './api';
import { outboxAll, outboxDel, outboxPut } from './idb';

export interface OutboxEntry {
  key: string;
  user: string;
  method: 'PUT' | 'POST' | 'DELETE';
  path: string;
  body?: unknown;
  /** 사진·음성: 먼저 올리고, 받은 파일 정보를 body.data.file 에 넣어 보낸다 */
  file?: { blob: Blob; name: string };
  label: string;
  at: number;
  tries: number;
  error?: string;
}

export interface OutboxApi {
  pending: OutboxEntry[];
  enqueue(e: Omit<OutboxEntry, 'user' | 'at' | 'tries'>): Promise<void>;
  flush(): void;
  discard(key: string): Promise<void>;
}

const RETRY_MS = 15_000;

export function useOutbox(
  token: string,
  userId: string,
  onRejected: (e: OutboxEntry, reason: string) => void,
  onSynced?: (res: SharedObject, entry: OutboxEntry) => void,
): OutboxApi {
  const [pending, setPending] = useState<OutboxEntry[]>([]);
  const busy = useRef(false);
  const again = useRef(false);
  const rejected = useRef(onRejected);
  rejected.current = onRejected;
  const syncedRef = useRef(onSynced);
  syncedRef.current = onSynced;

  const reload = useCallback(async () => {
    const all = await outboxAll<OutboxEntry>();
    const mine = all.filter(e => e.user === userId).sort((a, b) => a.at - b.at);
    setPending(mine);
    return mine;
  }, [userId]);

  const flush = useCallback(async () => {
    if (busy.current) { again.current = true; return; }
    busy.current = true;
    try {
      do {
        again.current = false;
        for (const e of await reload()) {
          try {
            let body = e.body;
            if (e.file) {
              try {
                const fd = new FormData();
                fd.append('file', e.file.blob, e.file.name);
                const up = await api<{ id: string; url: string; mime: string }>(token, '/api/files', { method: 'POST', body: fd });
                const b = body as { data: Record<string, unknown> };
                body = { ...b, data: { ...b.data, file: up } };
              } catch (fileErr) {
                const fStatus = fileErr instanceof ApiError ? fileErr.status : 0;
                if (fStatus === 0 || fStatus >= 500 || fStatus === 401 || fStatus === 408 || fStatus === 429) {
                  throw fileErr; // 통신 장애 시 재시도
                }
                console.warn('파일 업로드 거절되어 본문만 전송합니다:', fileErr);
              }
            }
            const res = await api<SharedObject>(token, e.path, { method: e.method, body: body === undefined ? undefined : JSON.stringify(body) });
            await outboxDel(e.key);
            if (res && typeof res === 'object' && 'id' in res) {
              syncedRef.current?.(res, e);
            }
          } catch (err) {
            const status = err instanceof ApiError ? err.status : 0;
            if (status === 0 || status >= 500 || status === 401 || status === 408 || status === 429) {
              // 통신 문제: 그대로 두고 나중에 다시
              await outboxPut({ ...e, tries: e.tries + 1, error: err instanceof Error ? err.message : String(err) });
              break;
            }
            // 서버가 거절(권한·형식): 다시 보내도 같으므로 빼고 알린다
            await outboxDel(e.key);
            rejected.current(e, err instanceof Error ? err.message : String(err));
          }
        }
      } while (again.current);
    } finally {
      busy.current = false;
      reload();
    }
  }, [reload, token]);

  const enqueue = useCallback(async (e: Omit<OutboxEntry, 'user' | 'at' | 'tries'>) => {
    await outboxPut({ ...e, user: userId, at: Date.now(), tries: 0 });
    flush();
  }, [flush, userId]);

  const discard = useCallback(async (key: string) => {
    await outboxDel(key);
    reload();
  }, [reload]);

  useEffect(() => {
    flush();
    const id = window.setInterval(flush, RETRY_MS);
    window.addEventListener('online', flush);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('online', flush);
    };
  }, [flush]);

  return { pending, enqueue, flush, discard };
}
