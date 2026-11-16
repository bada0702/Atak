/**
 * 단말 저장소 (IndexedDB). 통신이 끊겨도 마지막 공유 상황과 보내지 못한 보고를 지킨다.
 *  - kv: 사용자별 공유 객체 사본, 마지막 seq
 *  - outbox: 보낼 함 (보내지 못한 보고·그리기·요청)
 * 열 수 없는 환경(사생활 보호 모드 등)에서는 메모리로 대신한다 — 이번 실행 동안만 유지된다.
 */
const DB = 'athena-mobile';
const VERSION = 1;

let opening: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
  opening ??= new Promise(resolve => {
    try {
      const req = indexedDB.open(DB, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return opening;
}

const memory = { kv: new Map<string, unknown>(), outbox: new Map<string, unknown>() };

function run<T>(store: 'kv' | 'outbox', mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return open().then(db => new Promise<T>((resolve, reject) => {
    if (!db) return reject(new Error('no-idb'));
    const tx = db.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req.result as T);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  try { return await run<T>('kv', 'readonly', s => s.get(key)); } catch { return memory.kv.get(key) as T | undefined; }
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  try { await run('kv', 'readwrite', s => s.put(value, key)); } catch { memory.kv.set(key, value); }
}

export async function kvDel(key: string): Promise<void> {
  try { await run('kv', 'readwrite', s => s.delete(key)); } catch { memory.kv.delete(key); }
}

export async function outboxAll<T extends { key: string }>(): Promise<T[]> {
  try { return await run<T[]>('outbox', 'readonly', s => s.getAll()); } catch { return [...memory.outbox.values()] as T[]; }
}

export async function outboxPut<T extends { key: string }>(entry: T): Promise<void> {
  try { await run('outbox', 'readwrite', s => s.put(entry)); } catch { memory.outbox.set(entry.key, entry); }
}

export async function outboxDel(key: string): Promise<void> {
  try { await run('outbox', 'readwrite', s => s.delete(key)); } catch { memory.outbox.delete(key); }
}
