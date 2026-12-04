// KizaiFlow Driver Service Worker
// オフライン時にキャッシュからページを返す（GPS送信は失敗するが画面は維持）
const CACHE = 'kizaiflow-driver-v5';
const PRECACHE = ['/driver', '/driver.webmanifest', '/login.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(PRECACHE)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', e => {
  // APIリクエストはキャッシュしない（常にネットワーク）
  if (e.request.url.includes('/api/')) return;

  e.respondWith(
    fetch(e.request).catch(() => caches.match(e.request))
  );
});
