/* ATHENA Mobile 서비스 워커 — 위성·LTE 망에서 다시 받지 않도록 앱과 지도 타일을 단말에 둔다.
 *  - 앱 화면: 네트워크 우선, 끊기면 저장본
 *  - 정적 파일(해시 이름): 저장본 우선
 *  - 지도 타일: 저장본 우선 (최대 TILE_LIMIT 장, 오래된 것부터 지움)
 *  - API·WebSocket: 저장하지 않는다 (표적 정보는 항상 최신이어야 한다)
 */
const VERSION = 'v1';
const APP_CACHE = `athena-app-${VERSION}`;
const TILE_CACHE = `athena-tiles-${VERSION}`;
const TILE_LIMIT = 4000;
const SHELL = ['/', '/manifest.webmanifest', '/icon.svg'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(APP_CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('athena-') && k !== APP_CACHE && k !== TILE_CACHE)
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
  const cache = await caches.open(TILE_CACHE);
  const hit = await cache.match(request.url);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) {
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

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;
  if (url.pathname.startsWith('/tiles/')) event.respondWith(tile(request));
  else if (request.mode === 'navigate') event.respondWith(page(request));
  else if (url.pathname.startsWith('/assets/') || SHELL.includes(url.pathname)) event.respondWith(asset(request));
});
