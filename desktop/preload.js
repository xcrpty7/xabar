// Две поправки для сайта внутри Electron. Сайт не меняем: подстраиваем окружение под него.
// 1. backgroundThrottling: false оставляет document.hidden = false, даже когда окно спрятано.
//    Сайт по document.hidden решает, показать ли уведомление и считать ли сообщение прочитанным,
//    поэтому видимость окна сообщает main.js, а здесь мы отдаём её странице.
// 2. Сайт шлёт уведомления через service worker (registration.showNotification). Electron документирует
//    уведомления из страницы (new Notification) — на них и переводим; клик — как notificationclick в sw.js.
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const listeners = [];
let hidden = ipcRenderer.sendSync('xabar:is-hidden') === true;
ipcRenderer.on('xabar:hidden', (_e, h) => {
  hidden = h === true;
  for (const f of listeners) f(hidden);
});

contextBridge.executeInMainWorld({
  args: [
    hidden,
    (f) => listeners.push(f),
    () => ipcRenderer.send('xabar:show'),
  ],
  func: (initial, subscribe, showWindow) => {
    let hidden = initial;
    const D = Document.prototype;
    Object.defineProperty(D, 'hidden', { configurable: true, enumerable: true, get: () => hidden });
    Object.defineProperty(D, 'visibilityState', { configurable: true, enumerable: true, get: () => (hidden ? 'hidden' : 'visible') });
    subscribe((h) => {
      if (h === hidden) return;
      hidden = h;
      document.dispatchEvent(new Event('visibilitychange'));
    });

    if (!window.ServiceWorkerRegistration || !window.Notification) return;
    ServiceWorkerRegistration.prototype.showNotification = function (title, opts) {
      const o = opts || {};
      const n = new Notification(title, o);
      n.onclick = () => {
        n.close();
        showWindow();
        if (o.data) navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { open: o.data } }));
      };
      return Promise.resolve();
    };
  },
});
