/**
 * 보낼 함. 보고·그리기·요청은 먼저 여기 넣고 보낸다. 통신이 끊기면 단말에 남겨 두었다가
 * 망이 돌아오면 순서대로 다시 보낸다. 객체 PUT 은 단말이 만든 ID 라 여러 번 보내도 한 번만 저장된다.
 *
 * 같은 객체에 대한 고치기·지우기는 마지막 것만 남긴다 (key = obj:<id>).
 *
 * PR #11 (MeshCore 이중화): LTE 가 끊기면(fallback.active()) `flushOutboxEntry` 가
 *   · 허용 항목(위치·SOS·표적/마커·9-Line MEDEVAC·단문 텍스트)만 mesh 로 보내고 `meshSent: true` 로 남긴다
 *     (LTE 복귀 시 같은 ID 로 멱등 재PUT 후 삭제).
 *   · 제외 항목(사진·파일·DELETE·선/면 등)은 `meshBlocked` 사유를 남기고 큐에 대기시킨다.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SharedObject } from '../types';
import { api, ApiError } from './api';
import { outboxAll, outboxDel, outboxPut } from './idb';
import {
  flushOutboxEntry,
  type MeshOutboxEntry, type OutboxFallbackBridge, type OutboxHttpResult,
} from './meshcore/meshcoreTransport';

export interface OutboxEntry extends MeshOutboxEntry {
  user: string;
  /** 사진·음성: 먼저 올리고, 받은 파일 정보를 body.data.file 에 넣어 보낸다 */
  file?: { blob: Blob; name: string };
}

export interface OutboxApi {
  pending: OutboxEntry[];
  enqueue(e: Omit<OutboxEntry, 'user' | 'at' | 'tries'>): Promise<void>;
  flush(): void;
  discard(key: string): Promise<void>;
  /** 항목 하나를 고쳐 저장 (meshFailed·meshAckedAt 표시 등) */
  patch(key: string, patch: Partial<OutboxEntry>): Promise<void>;
}

const RETRY_MS = 15_000;

export function useOutbox(
  token: string,
  userId: string,
  onRejected: (e: OutboxEntry, reason: string) => void,
  onSynced?: (res: SharedObject, entry: OutboxEntry) => void,
  fallback?: OutboxFallbackBridge | null,
): OutboxApi {
  const [pending, setPending] = useState<OutboxEntry[]>([]);
  const busy = useRef(false);
  const again = useRef(false);
  const rejected = useRef(onRejected);
  rejected.current = onRejected;
  const syncedRef = useRef(onSynced);
  syncedRef.current = onSynced;
  const fallbackRef = useRef(fallback);
  fallbackRef.current = fallback;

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
          const r = await flushOutboxEntry(e, {
            sendHttp: async (entry): Promise<OutboxHttpResult> => {
              try {
                let body = entry.body;
                if (e.file) {
                  // 업로드가 거절되면 본문도 보내지 않는다 — 사진 없이 저장하면 기존 사진까지 지워진다
                  const fd = new FormData();
                  fd.append('file', e.file.blob, e.file.name);
                  const up = await api<{ id: string; url: string; mime: string }>(token, '/api/files', { method: 'POST', body: fd });
                  const b = body as { data: Record<string, unknown> };
                  body = { ...b, data: { ...b.data, file: up } };
                }
                const res = await api<unknown>(token, entry.path, { method: entry.method, body: body === undefined ? undefined : JSON.stringify(body) });
                return { kind: 'ok', res };
              } catch (err) {
                const status = err instanceof ApiError ? err.status : 0;
                const message = err instanceof Error ? err.message : String(err);
                if (status === 0) return { kind: 'transport', message };
                if (status >= 500 || status === 401 || status === 408 || status === 429) return { kind: 'retry', message };
                return { kind: 'rejected', message };
              }
            },
            store: {
              put: (entry) => outboxPut(entry as OutboxEntry),
              del: (key) => outboxDel(key),
            },
            fallback: fallbackRef.current,
          });
          if (r.outcome === 'sent') {
            const res = r.res;
            if (res && typeof res === 'object' && 'id' in res) syncedRef.current?.(res as SharedObject, e);
            continue;
          }
          if (r.outcome === 'rejected') {
            rejected.current(e, r.reason);
            continue;
          }
          // mesh-sent / mesh-wait: outbox 에 남겨 두고 다음 항목으로
          if (r.outcome === 'mesh-sent' || r.outcome === 'mesh-wait') continue;
          // retry / mesh-blocked: 통신이 아직 안 되므로 이번 주기는 여기서 멈춘다
          break;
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

  const patch = useCallback(async (key: string, p: Partial<OutboxEntry>) => {
    const all = await outboxAll<OutboxEntry>();
    const cur = all.find(e => e.key === key && e.user === userId);
    if (!cur) return;
    await outboxPut({ ...cur, ...p });
    reload();
  }, [reload, userId]);

  useEffect(() => {
    flush();
    const id = window.setInterval(flush, RETRY_MS);
    window.addEventListener('online', flush);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('online', flush);
    };
  }, [flush]);

  return { pending, enqueue, flush, discard, patch };
}
