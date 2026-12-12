import { openDb, flush } from './db.js';
import { Net } from './net.js';
import * as S from './store.js';
import * as R from './rooms.js';
import { $, toast, batcher } from './util.js';
import { blip } from './media.js';
import { ui, isMobile } from './ui/state.js';
import * as Nav from './ui/nav.js';
import * as Chat from './ui/chat.js';
import * as Stage from './ui/stage.js';
import * as M from './ui/modals.js';

const { state, bus } = S;
let swReg = null;
// Глушим только догрузку истории сервера: часы собеседника могут отставать, а личное сообщение — честно
// пролежать в его очереди часы (P2P). Звук и так не чаще раза в секунду, уведомления схлопываются по чату.
const OLD_MSG_MS = 12 * 3600e3;
ui.netStatus = 'connecting';

ui.render = batcher({
  rail: Nav.renderRail,
  side: Nav.renderSide,
  user: Nav.renderUser,
  voice: Nav.renderVoice,
  head: Chat.renderHead,
  banner: Chat.renderBanner,
  msgs: Chat.renderMessages,
  typing: Chat.renderTyping,
  members: Chat.renderMembers,
  stage: Stage.renderStage,
  layout: renderLayout,
});
const renderAll = () => ['rail', 'side', 'user', 'voice', 'head', 'banner', 'members', 'stage', 'layout'].forEach(ui.render);

// ---------- запуск ----------
function lockAndBoot() {
  // Одна вкладка на устройство: вторая не трогает базу и не перезаписывает её старым снимком.
  if (!navigator.locks) return boot();
  navigator.locks.request('xabar-main', { ifAvailable: true }, (lock) => {
    if (!lock) {
      document.body.innerHTML = `<div class="other-tab"><h2>Xabar уже открыт</h2><p>Приложение работает в другой вкладке или окне. Закройте его и обновите эту страницу.</p><button onclick="location.reload()">Обновить</button></div>`;
      return;
    }
    boot();
    return new Promise(() => {}); // держим блокировку, пока открыта страница
  });
}

async function boot() {
  M.applyTheme(localStorage.getItem('theme') || 'dark');
  fitViewport();
  Nav.initNav();
  Chat.initChat();
  Stage.initStage();
  try {
    await openDb();
  } catch (e) {
    console.error(e);
    return toast('Не удалось открыть базу SQLite: ' + (e.message || e));
  }
  if ('serviceWorker' in navigator) {
    const hadSw = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js').then((r) => (swReg = r)).catch(() => {});
    // Новый service worker встал (вышла новая версия) — предлагаем перезапуск, а не перезагружаем сами:
    // может идти звонок или набираться сообщение.
    navigator.serviceWorker.addEventListener('controllerchange', () => hadSw && showUpdatePrompt());
    navigator.serviceWorker.addEventListener('message', (e) => openTarget(e.data?.open));
  }
  state.me = await S.loadMe();
  if (!state.me) {
    return M.onboarding(async (u, name, color) => {
      state.me = await S.createMe(u, name, color);
      start();
    });
  }
  start();
}

function start() {
  const net = new Net(state.me, S.netHooks);
  if (/[?&]e2e\b/.test(location.search)) window.__x = { S, R, state, ui }; // хук для автотестов
  S.attachNet(net);
  R.initRooms({
    net,
    me: () => state.me.username,
    targets: (room) =>
      room.kind === 'dm' ? [room.peer] : S.members(room.gid).map((m) => m.username).filter((u) => u !== state.me.username),
    allowed: (u, key) => {
      if (key.startsWith('dm:')) return key === R.dmKey(state.me.username, u);
      const ch = S.channel(key.slice(2));
      return !!ch && ch.kind === 'voice' && !ch.deleted && S.isMember(ch.gid, u) && S.isMember(ch.gid, state.me.username);
    },
    logCall: S.logCall,
    name: (u) => S.contact(u).name,
    notify,
    toast,
  });
  net.addEventListener('status', (e) => {
    ui.netStatus = e.detail;
    ['user', 'banner', 'side'].forEach(ui.render);
    if (e.detail === 'online') keepConnected(true);
  });
  net.addEventListener('call', (e) => R.onCall(e.detail.u, e.detail.mc));
  net.addEventListener('online', (e) => R.onPeerOnline(e.detail));
  net.addEventListener('offline', (e) => R.onPeerOffline(e.detail));
  net.start();
  setInterval(() => keepConnected(false), 4000);
  wireEvents();
  watchNarrow();
  renderAll();
  handleHash();
  if (!isMobile()) ui.openView({ type: 'dm', id: state.me.username });
  else ui.render('layout');
}

function keepConnected(force) {
  for (const u of S.peersToKeep()) state.net.connect(u, force);
  const inv = S.pendingInvite();
  if (inv) state.net.connect(inv.from, force);
}

function handleHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  const add = (p.get('add') || '').toLowerCase();
  const join = p.get('join') || '';
  if (add || join) history.replaceState(null, '', location.pathname);
  if (add && add !== state.me.username && /^[a-z0-9_]{3,24}$/.test(add)) {
    S.ensureContact(add);
    ui.openServer(null);
    ui.openView({ type: 'dm', id: add });
  }
  const m = /^([a-z0-9]{6,40})\.([a-z0-9_]{3,24})$/.exec(join);
  if (m && m[2] !== state.me.username) {
    if (S.group(m[1]) && S.isMember(m[1], state.me.username)) return ui.openServer(m[1]);
    S.setInvite(m[1], m[2]);
    toast('Подключаемся к серверу… Нужен кто-то из участников онлайн');
  }
}

// ---------- навигация ----------
ui.openServer = (gid) => {
  ui.server = gid;
  if (gid) {
    const chs = S.channels(gid);
    const last = localStorage.getItem('xabar-last-' + gid);
    const pick = chs.find((c) => c.id === last && c.kind === 'text') || chs.find((c) => c.kind === 'text');
    if (pick && !isMobile()) ui.openView({ type: 'ch', id: pick.id, gid });
  }
  ['rail', 'side'].forEach(ui.render);
};

ui.openView = (view) => {
  const prev = ui.view;
  if (view.type === 'voice') {
    const ch = S.channel(view.id);
    if (!ch) return;
    // Клик по голосовому каналу = зайти в него (как в Discord) и показать сцену.
    if (R.current()?.key !== R.voiceKey(view.id)) R.join({ key: R.voiceKey(view.id), kind: 'voice', gid: ch.gid, ch: ch.id, title: ch.name });
  }
  ui.view = view;
  if (view.type === 'ch') localStorage.setItem('xabar-last-' + view.gid, view.id);
  Chat.onViewChange(prev, view);
  if (isMobile() && !ui.layers.some((l) => l.name === 'view')) ui.pushLayer('view', closeViewNow);
  S.markRead(view);
  renderAll();
  Chat.renderMessages();
  Chat.renderTyping();
};

function closeViewNow() {
  Chat.onViewChange(ui.view, null);
  ui.view = null;
  renderAll();
}
// Закрыть беседу: если слоя истории нет (открыли в широкой раскладке) — закрываем напрямую.
ui.closeView = () => (ui.layers.some((l) => l.name === 'view') ? ui.closeLayer('view') : closeViewNow());

// Беседа открыта в широкой раскладке (телефон в альбомной) — при переходе в узкую
// добавляем слой «view», иначе стрелка «назад» ничего не закроет.
function watchNarrow() {
  const mq = matchMedia('(max-width: 820px)');
  mq.addEventListener('change', (e) => {
    if (e.matches && ui.view && !ui.layers.some((l) => l.name === 'view')) ui.pushLayer('view', closeViewNow);
  });
}

function renderLayout() {
  const app = $('#app');
  app.classList.toggle('open', !!ui.view);
  app.classList.toggle('in-server', !!ui.server);
}

function openTarget(t) {
  if (!t) return;
  if (t.dm) {
    ui.openServer(null);
    ui.openView({ type: 'dm', id: t.dm });
  } else if (t.ch) {
    const ch = S.channel(t.ch);
    if (ch) {
      ui.openServer(ch.gid);
      ui.openView({ type: 'ch', id: ch.id, gid: ch.gid });
    }
  }
}

// ---------- слои и кнопка «назад» ----------
// Каждый слой (беседа на телефоне, окно, просмотр фото) — запись в истории:
// системная кнопка «назад» закрывает верхний слой, а не всё приложение.
ui.layers = [];
let ignorePop = 0;
ui.pushLayer = (name, close) => {
  ui.layers.push({ name, close });
  history.pushState({ layer: ui.layers.length }, '');
};
ui.closeLayer = (name) => {
  const i = ui.layers.map((l) => l.name).lastIndexOf(name);
  if (i < 0) return;
  const [l] = ui.layers.splice(i, 1);
  l.close();
  // Закрываем сразу, а запись истории убираем следом (popstate от неё пропускаем).
  ignorePop++;
  history.back();
};
window.addEventListener('popstate', () => {
  if (ignorePop > 0) return void ignorePop--;
  const l = ui.layers.pop();
  if (l) l.close();
});

// ---------- уведомления ----------
let lastBlip = 0;
function notify(title, body, target) {
  const viewing =
    !document.hidden && ui.view && ((target.dm && ui.view.type === 'dm' && ui.view.id === target.dm) || (target.ch && ui.view.id === target.ch));
  if (viewing) return;
  const now = Date.now();
  if (now - lastBlip > 1000) {
    lastBlip = now;
    blip();
  }
  if (!document.hidden || window.Notification?.permission !== 'granted') return;
  const opts = { body, tag: 'xabar-' + (target.dm || target.ch), icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', data: target };
  if (swReg) swReg.showNotification(title, opts).catch(() => {});
  else new Notification(title, opts);
}
ui.notify = notify;

// Бейдж считаем не чаще раза в 150 мс: на пачке входящих это дорогой пересчёт всех чатов.
// Не rAF: в скрытой вкладке кадры не идут, а бейдж нужен именно там.
let badgeTimer = 0;
function updateBadge() {
  if (badgeTimer) return;
  badgeTimer = setTimeout(() => {
    badgeTimer = 0;
    paintBadge();
  }, 150);
}

function paintBadge() {
  const dm = S.dmList().reduce((a, c) => a + (c.unread || 0), 0);
  const gr = S.groupList().reduce((a, g) => a + (g.unread || 0), 0);
  const total = dm + gr;
  document.title = total ? `(${total}) Xabar` : 'Xabar';
  if (navigator.setAppBadge) (total ? navigator.setAppBadge(total) : navigator.clearAppBadge()).catch(() => {});
}

// ---------- события ----------
function wireEvents() {
  bus.addEventListener('contacts', () => ['rail', 'side', 'head', 'members', 'banner'].forEach(ui.render));
  bus.addEventListener('groups', () => {
    if (ui.server && !S.isMember(ui.server, state.me.username)) {
      ui.server = null;
      if (ui.view && ui.view.type !== 'dm') ui.view = null;
    }
    if (ui.view && ui.view.type !== 'dm' && !S.channel(ui.view.id)?.id) ui.view = null;
    ['rail', 'side', 'head', 'members', 'layout'].forEach(ui.render);
    updateBadge();
  });
  bus.addEventListener('joined', (e) => {
    const g = S.group(e.detail);
    toast(`Вы на сервере «${g?.name || ''}»`);
    ui.openServer(e.detail);
  });
  bus.addEventListener('presence', () => ['side', 'head', 'members', 'stage', 'rail'].forEach(ui.render));
  bus.addEventListener('typing', (e) => {
    if (ui.view && S.chatKey(ui.view) === e.detail.chat) ui.render('typing');
    ui.render('side');
  });
  bus.addEventListener('message', (e) => {
    const { chat, id, incoming } = e.detail;
    if (ui.view && S.chatKey(ui.view) === chat) Chat.appendMessage(id);
    ['side', 'rail', 'typing'].forEach(ui.render);
    updateBadge();
    if (incoming) {
      const m = S.message(id);
      if (!m || (m.gid && Date.now() - m.ts > OLD_MSG_MS)) return; // старая история сервера — без звука
      const who = S.contact(m.author).name;
      const body = m.kind === 'voice' ? '🎤 Голосовое сообщение' : m.kind === 'image' ? '🖼 Фото' : m.text;
      if (m.gid) {
        const ch = S.channel(chat.slice(1));
        notify(`${who} · #${ch?.name || ''}`, body, { ch: ch?.id });
      } else notify(who, body, { dm: chat });
    }
  });
  bus.addEventListener('status', (e) => {
    Chat.updateStatus(e.detail.ids);
    ui.render('side');
  });
  bus.addEventListener('deleted', (e) => {
    if (ui.view && S.chatKey(ui.view) === e.detail.chat) Chat.removeMessage(e.detail.id);
    ui.render('side');
  });
  bus.addEventListener('keywarn', (e) => {
    toast(`⚠ Ключ @${e.detail} изменился — сообщения не отправляются, пока вы не подтвердите`);
    ['banner', 'side'].forEach(ui.render);
  });
  bus.addEventListener('rtc', (e) => R.onSignal(e.detail.u, e.detail.d));

  R.rtc.addEventListener('update', () => {
    if (!R.current()) $('#audioPrompt')?.remove(); // вышли из звонка — кнопка не нужна
    ['stage', 'voice', 'side', 'head', 'user', 'layout'].forEach(ui.render);
  });
  R.rtc.addEventListener('speaking', () => Stage.paintSpeaking());
  R.rtc.addEventListener('stats', () => Nav.paintStats());
  R.rtc.addEventListener('incoming', () => Stage.renderIncoming());
  R.rtc.addEventListener('autoplay', showAudioPrompt);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    // Открытое неделями приложение само не проверяет обновления — проверяем не чаще раза в час.
    if (swReg && Date.now() - (swReg.checked || 0) > 3600e3) {
      swReg.checked = Date.now();
      swReg.update().catch(() => {});
    }
    state.net?.wake();
    if (ui.view) S.markRead(ui.view);
    updateBadge();
  });
  window.addEventListener('online', () => state.net?.wake());
  window.addEventListener('pageshow', (e) => e.persisted && location.reload());
  window.addEventListener('beforeunload', () => flush());
  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.shiftKey && e.code === 'KeyM') {
      e.preventDefault();
      R.toggleMic();
    } else if (mod && e.shiftKey && e.code === 'KeyD') {
      e.preventDefault();
      R.toggleDeaf();
    } else if (e.key === 'Escape') {
      if ($('#ctx').classList.contains('show')) return $('#ctx').classList.remove('show');
      const top = ui.layers[ui.layers.length - 1];
      if (top && top.name !== 'view') return ui.closeLayer(top.name);
    }
  });
  updateBadge();
}

// Браузер не дал автозапуск звука собеседников — просим нажать кнопку (нужен жест пользователя).
function showUpdatePrompt() {
  if ($('#updatePrompt')) return;
  const b = document.createElement('button');
  b.id = 'updatePrompt';
  b.className = 'audio-prompt update-prompt';
  b.textContent = '✨ Вышла новая версия — обновить';
  b.onclick = async () => {
    if (R.current() && !confirm('Идёт звонок. Обновить и выйти из него?')) return;
    await flush();
    location.reload();
  };
  document.body.append(b);
}

function showAudioPrompt() {
  if ($('#audioPrompt')) return;
  const b = document.createElement('button');
  b.id = 'audioPrompt';
  b.className = 'audio-prompt';
  b.textContent = '🔊 Включить звук';
  b.onclick = () => {
    try {
      R.resumeAudio?.();
    } catch (e) {
      console.error('resumeAudio', e);
    }
    b.remove();
  };
  document.body.appendChild(b);
}

// Клавиатура на телефоне: высота по видимой области (iOS не уменьшает 100dvh).
function fitViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const fit = () => {
    document.documentElement.style.setProperty('--vh', `${vv.height}px`);
    document.documentElement.classList.toggle('kb', window.innerHeight - vv.height > 140);
    if (vv.offsetTop > 0) window.scrollTo(0, 0);
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  fit();
}

lockAndBoot();
