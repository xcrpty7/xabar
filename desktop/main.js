// Xabar для macOS: окно с живым сайтом https://xcrpty7.github.io/xabar/.
// Приложение обновляется вместе с сайтом; здесь только то, чего браузер не даёт:
// разрешения, системный выбор экрана, жизнь в фоне, Dock, один экземпляр.
'use strict';
const path = require('node:path');
const { app, BrowserWindow, Menu, clipboard, desktopCapturer, ipcMain, session, shell, systemPreferences } = require('electron');

const SITE = 'https://xcrpty7.github.io/xabar/';
const ORIGIN = new URL(SITE).origin;
const BG = '#1e1f22'; // --rail тёмной темы (css/app.css): фон до первой отрисовки сайта
const TEST = process.env.XABAR_TEST === '1';
const ALLOWED = new Set(['media', 'display-capture', 'notifications', 'fullscreen', 'clipboard-sanitized-write', 'speaker-selection']);

if (TEST) {
  // Автотест: фальшивые камера и микрофон без системных запросов, CDP на 9222, отдельный профиль.
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
  app.commandLine.appendSwitch('remote-debugging-port', '9222');
  app.setPath('userData', process.env.XABAR_TEST_PROFILE || path.join(app.getPath('appData'), 'Xabar-test'));
}

const originOf = (u) => {
  try {
    return new URL(u).origin;
  } catch {
    return '';
  }
};
const isApp = (u) => {
  try {
    const x = new URL(u);
    return x.origin === ORIGIN && x.pathname.startsWith(new URL(SITE).pathname);
  } catch {
    return false;
  }
};
const openOutside = (u) => {
  if (/^(https?|mailto):/i.test(u)) shell.openExternal(u).catch((e) => console.error('openExternal:', e.message));
};

let win = null;
let quitting = false;
let hidden = false; // окно спрятано, свёрнуто или закрыто другими окнами

function setHidden(h) {
  if (h === hidden || !win) return;
  hidden = h;
  win.webContents.send('xabar:hidden', h);
}

function showWindow() {
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 380,
    minHeight: 560,
    title: 'Xabar',
    backgroundColor: BG,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      backgroundThrottling: false, // звонки и пульс сети не тормозят в фоне
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const wc = win.webContents;

  // Внешние ссылки — в браузер. Ссылки-приглашения на сам Xabar (#join=…, #add=…) — в это окно.
  wc.setWindowOpenHandler(({ url }) => {
    if (!isApp(url)) openOutside(url);
    else if (new URL(url).hash) wc.loadURL(url);
    return { action: 'deny' };
  });
  const guard = (e, url) => {
    if (isApp(url)) return;
    e.preventDefault();
    openOutside(url);
  };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3) return; // -3: загрузку отменили сами
    console.error('load failed:', code, desc, url);
    setTimeout(() => win && !win.isDestroyed() && wc.loadURL(startUrl()), 5000);
  });
  // В Electron нет своего меню по правой кнопке: даём «Вырезать/Скопировать/Вставить» там,
  // где сайт не показал своё (его меню сообщений отменяет системное событие).
  wc.on('context-menu', (_e, p) => {
    const items = p.isEditable
      ? [{ role: 'cut', label: 'Вырезать' }, { role: 'copy', label: 'Скопировать' }, { role: 'paste', label: 'Вставить' }, { type: 'separator' }, { role: 'selectAll', label: 'Выбрать все' }]
      : p.selectionText.trim()
        ? [{ role: 'copy', label: 'Скопировать' }]
        : [];
    if (p.linkURL && /^https?:/i.test(p.linkURL)) items.push({ label: 'Скопировать ссылку', click: () => clipboard.writeText(p.linkURL) });
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });
  wc.on('render-process-gone', (_e, d) => {
    console.error('renderer gone:', d.reason);
    if (d.reason !== 'clean-exit' && !quitting) wc.reload();
  });

  // Как у мессенджеров на Mac: красная кнопка и Cmd+W прячут окно, приложение живёт дальше.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    if (win.isFullScreen()) {
      win.once('leave-full-screen', () => win.hide());
      win.setFullScreen(false);
    } else win.hide();
  });
  win.on('closed', () => (win = null));
  // backgroundThrottling: false держит document.hidden = false всегда — без этого сайт
  // не узнает, что окно не видно, и не покажет уведомление. Сообщаем сами (preload.js).
  win.on('hide', () => setHidden(true));
  win.on('minimize', () => setHidden(true));
  win.on('show', () => setHidden(win.isMinimized()));
  win.on('restore', () => setHidden(false));

  wc.loadURL(startUrl());
}

const startUrl = () => (TEST ? SITE + '?e2e' : SITE);

function setupSession() {
  const ses = session.defaultSession; // на диске: профиль и база переживают перезапуск
  const ok = (permission, origin) => origin === ORIGIN && ALLOWED.has(permission);

  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => ok(permission, originOf(requestingOrigin)));
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const origin = originOf(details.requestingUrl || wc?.getURL() || '');
    if (!ok(permission, origin)) return callback(false);
    if (permission !== 'media' || TEST || process.platform !== 'darwin') return callback(true);
    // Камера и микрофон: сначала системное разрешение macOS (окно с текстом из Info.plist).
    const kinds = (details.mediaTypes || []).map((t) => (t === 'video' ? 'camera' : 'microphone'));
    Promise.all(kinds.map((k) => (systemPreferences.getMediaAccessStatus(k) === 'granted' ? true : systemPreferences.askForMediaAccess(k))))
      .then((r) => callback(r.every(Boolean)))
      .catch((e) => {
        console.error('media access:', e.message);
        callback(false);
      });
  });

  // Демонстрация экрана: системный выбор экрана или окна (macOS 15+). Обработчик ниже — запасной путь,
  // когда системного выбора нет: первый экран. В автотесте — своё окно, без разрешения на запись экрана.
  ses.setDisplayMediaRequestHandler(
    (request, callback) => {
      if (originOf(request.securityOrigin) !== ORIGIN) return callback(null);
      if (TEST) return callback(request.frame ? { video: request.frame } : null);
      desktopCapturer
        .getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 } })
        .then((list) => {
          const src = list.find((s) => s.id.startsWith('screen:')) || list[0];
          callback(src ? { video: src } : null);
        })
        .catch((e) => {
          console.error('desktopCapturer:', e.message);
          callback(null);
        });
    },
    { useSystemPicker: !TEST }
  );
}

function setupMenu() {
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: 'О программе Xabar' },
        { type: 'separator' },
        { role: 'services', label: 'Службы' },
        { type: 'separator' },
        { role: 'hide', label: 'Скрыть Xabar' },
        { role: 'hideOthers', label: 'Скрыть остальные' },
        { role: 'unhide', label: 'Показать все' },
        { type: 'separator' },
        { role: 'quit', label: 'Завершить Xabar' },
      ],
    },
    {
      label: 'Правка',
      submenu: [
        { role: 'undo', label: 'Отменить' },
        { role: 'redo', label: 'Повторить' },
        { type: 'separator' },
        { role: 'cut', label: 'Вырезать' },
        { role: 'copy', label: 'Скопировать' },
        { role: 'paste', label: 'Вставить' },
        { role: 'pasteAndMatchStyle', label: 'Вставить без оформления' },
        { role: 'delete', label: 'Удалить' },
        { role: 'selectAll', label: 'Выбрать все' },
      ],
    },
    {
      label: 'Вид',
      submenu: [
        { role: 'reload', label: 'Перезагрузить' },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Фактический размер' },
        { role: 'zoomIn', label: 'Увеличить' },
        { role: 'zoomOut', label: 'Уменьшить' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Во весь экран' },
      ],
    },
    { role: 'windowMenu', label: 'Окно' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

if (!app.requestSingleInstanceLock()) {
  app.quit(); // второй запуск: первый экземпляр сам покажет окно (second-instance)
} else {
  app.on('second-instance', showWindow);
  app.on('activate', showWindow); // клик по значку в Dock
  app.on('before-quit', () => {
    quitting = true;
    setHidden(true); // сайт сразу сохраняет базу, не дожидаясь выгрузки страницы
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  ipcMain.on('xabar:show', showWindow); // клик по уведомлению
  ipcMain.on('xabar:is-hidden', (e) => (e.returnValue = hidden));

  app.whenReady().then(() => {
    app.setAboutPanelOptions({ applicationName: 'Xabar', applicationVersion: app.getVersion(), website: SITE });
    setupSession();
    setupMenu();
    createWindow();
  });
}
