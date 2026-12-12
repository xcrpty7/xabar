// Service worker: офлайн-оболочка приложения + клик по уведомлению.
const CACHE = 'xabar-v2';
const ASSETS = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css', 'css/chat.css', 'css/stage.css',
  'js/app.js', 'js/db.js', 'js/net.js', 'js/store.js', 'js/rooms.js', 'js/crypto.js', 'js/util.js', 'js/media.js',
  'js/ui/state.js', 'js/ui/nav.js', 'js/ui/chat.js', 'js/ui/stage.js', 'js/ui/modals.js',
  'vendor/sql-wasm.js', 'vendor/sql-wasm.wasm', 'vendor/peerjs.min.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

// Сначала сеть (свежая версия после деплоя), без сети — кэш.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('index.html')))
  );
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
