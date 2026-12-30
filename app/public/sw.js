/* ATHENA Mobile 서비스 워커 — MeshCore·LTE 망에서 다시 받지 않도록 앱과 지도 타일을 단말에 둔다.
 *  - 앱 화면: 네트워크 우선, 끊기면 저장본
 *  - 정적 파일(해시 이름): 저장본 우선
 *  - 지도 타일: 저장본 우선. 먼저 오프라인 지도(설정에서 미리 받은 지역, OFFLINE_CACHE)를 찾고,
 *    없으면 본 곳 자동 캐시(최대 TILE_LIMIT 장, 오래된 것부터 지움)를 찾는다
 *  - API·WebSocket: 저장하지 않는다 (표적 정보는 항상 최신이어야 한다)
 */
const VERSION = 'v16'; // v16: SOS 경보음 미리 저장. v15: 고도 타일 30m(주소 ?v=2) — 예전 GEBCO 고도 타일이 든 본 곳 캐시를 비운다
const APP_CACHE = `athena-app-${VERSION}`;
const TILE_CACHE = `athena-tiles-${VERSION}`;
const TILE_LIMIT = 4000;
// 미리 받은 지역 (app/src/core/offlineMap.ts). 버전과 상관없이 유지하고 개수 제한으로 지우지 않는다
const OFFLINE_CACHE = 'athena-offline';
const SHELL = ['/', '/manifest.webmanifest', '/icon.svg', '/sounds/soundreality-sos-signal-137144.mp3'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(APP_CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('athena-') && k !== APP_CACHE && k !== TILE_CACHE && k !== OFFLINE_CACHE)
        .map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

let tilePuts = 0;
async function trimTiles() {
  const cache = await caches.open(TILE_CACHE);
  const keys = await cache.keys();
  const extra = keys.length - TILE_LIMIT;
  for (let i = 0; i < extra; i++) await cache.delete(keys[i]);
}

async function tile(request) {
  const saved = await (await caches.open(OFFLINE_CACHE)).match(request.url);
  if (saved) return saved;
  const cache = await caches.open(TILE_CACHE);
  const hit = await cache.match(request.url);
  if (hit) return hit;
  const res = await fetch(request);
  // no-store: 게이트웨이에 자료가 없어 빈 응답 (예: 건물 자료 파일 없음) — 남겨 두면 자료를 넣어도 계속 비어 보인다
  if (res.ok && !(res.headers.get('Cache-Control') || '').includes('no-store')) {
    await cache.put(request.url, res.clone());
    if (++tilePuts % 200 === 0) trimTiles();
  }
  return res;
}

async function asset(request) {
  const cache = await caches.open(APP_CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) cache.put(request, res.clone());
  return res;
}

async function page(request) {
  const cache = await caches.open(APP_CACHE);
  try {
    const res = await fetch(request);
    if (res.ok) cache.put('/', res.clone());
    return res;
  } catch {
    return (await cache.match('/')) || Response.error();
  }
}

// 오프라인 지도를 받을 때 앱이 지금 쓰는 파일(화면·스크립트·지도 워커)을 함께 저장한다.
// 첫 방문에는 서비스 워커가 늦게 붙어 이미 받은 파일이 저장되지 않았을 수 있다 (오프라인에서 빈 화면 방지)
self.addEventListener('message', event => {
  const msg = event.data || {};
  if (msg.type !== 'cache-app' || !Array.isArray(msg.urls)) return;
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE);
    const urls = msg.urls.filter(u => {
      try {
        const url = new URL(u, self.location.origin);
        return url.origin === self.location.origin && (url.pathname === '/' || url.pathname.startsWith('/assets/') || SHELL.includes(url.pathname));
      } catch { return false; }
    });
    let ok = 0;
    for (const u of new Set(urls)) {
      try {
        const res = await fetch(u, { cache: 'no-cache' });
        if (res.ok) { await cache.put(new URL(u, self.location.origin).pathname === '/' ? '/' : u, res); ok++; }
      } catch { /* 통신 끊김 */ }
    }
    event.source?.postMessage({ type: 'cache-app-done', ok, total: urls.length });
  })());
});

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET') return;
  if (url.origin === self.location.origin) {
    // 관리자 대시보드는 온라인 전용 — 단말 앱 캐시('/')에 섞이면 안 된다
    // APK 다운로드는 '화면 이동' 요청이라 page() 가 받으면 앱 화면('/') 캐시를 APK 로 덮는다 — 거치지 않게
    if (url.pathname.startsWith('/api/') || url.pathname === '/ws' || url.pathname.startsWith('/admin') || url.pathname.endsWith('.apk')) return;
    if (url.pathname.startsWith('/tiles/')) event.respondWith(tile(request));
    else if (request.mode === 'navigate') event.respondWith(page(request));
    else if (url.pathname.startsWith('/assets/') || SHELL.includes(url.pathname)) event.respondWith(asset(request));
  } else if (url.hostname.includes('cartocdn.com')) {
    event.respondWith(tile(request));
  }
});
