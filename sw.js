// Service worker: офлайн-оболочка приложения + клик по уведомлению.
// Все файлы релиза кэшируются одним набором и отдаются из него: новый store.js никогда не встретится
// со старым crypto.js (иначе импорт падает и приложение не стартует), а запуск мгновенный даже без сети.
// При каждом релизе поднимать VERSION: браузер скачает новый набор в фоне, приложение предложит «Обновить».
const VERSION = 4;
const CACHE = 'xabar-v' + VERSION;
const ASSETS = [
  './', 'manifest.webmanifest', 'css/app.css', 'css/chat.css', 'css/stage.css',
  'js/app.js', 'js/db.js', 'js/net.js', 'js/store.js', 'js/rooms.js', 'js/crypto.js', 'js/util.js', 'js/media.js',
  'js/ui/state.js', 'js/ui/nav.js', 'js/ui/chat.js', 'js/ui/stage.js', 'js/ui/modals.js',
  'vendor/sql-wasm.js', 'vendor/sql-wasm.wasm', 'vendor/peerjs.min.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' — мимо HTTP-кэша (GitHub Pages держит файлы до 10 минут), иначе набор вышел бы смешанным.
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

async function respond(req) {
  const cache = await caches.open(CACHE);
  // Навигация (в том числе ?e2e, #join=…) — всегда оболочка из набора.
  const hit = req.mode === 'navigate' ? await cache.match('./') : await cache.match(req, { ignoreSearch: true });
  return hit || fetch(req);
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(respond(e.request));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const data = e.notification.data || null;
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const w = list[0];
      if (w) {
        w.focus();
        if (data) w.postMessage({ open: data });
        return;
      }
      return self.clients.openWindow('./');
    })
  );
});
