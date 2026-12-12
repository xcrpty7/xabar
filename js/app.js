import { openDb, flush, exportBytes, importBytes, wipe, media } from './db.js';
import { Net } from './net.js';
import * as S from './store.js';
import { $, $$, esc, ic, avatar, hm, dur, listTime, dayLabel, lastSeen, toast, linkify, compressImage } from './util.js';
import { startRec, stopRec, isRecording, blip } from './media.js';
import { initCalls, startCall, onSignal, inCall } from './call.js';

const { state, bus } = S;
const urls = new Map(); // id -> objectURL
let replyTo = null;
let lastTypingSent = 0;
let installEvt = null;
let swReg = null;

// ---------- запуск ----------
async function boot() {
  applyTheme(localStorage.getItem('theme') || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
  paintStatic();
  try {
    await openDb();
  } catch (e) {
    console.error(e);
    return toast('Не удалось открыть базу SQLite');
  }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').then((r) => (swReg = r)).catch(() => {});
  navigator.serviceWorker?.addEventListener('message', (e) => e.data?.open && openChat(e.data.open));
  state.me = S.getMe();
  if (!state.me) return onboarding();
  start();
}

function start() {
  const net = new Net(state.me);
  S.attachNet(net);
  initCalls({ net, contact: S.contact, ensureContact: S.ensureContact, logCall: S.logCall, notify });
  net.addEventListener('status', (e) => setNet(e.detail));
  net.addEventListener('taken', () => {
    setNet('taken');
    toast('Этот ник уже используется на другом устройстве в сети');
  });
  net.start();
  setInterval(() => S.chatList().forEach((c) => net.connect(c.username)), 4000);
  net.addEventListener('status', (e) => e.detail === 'online' && S.chatList().forEach((c) => net.connect(c.username)));
  renderList();
  const add = new URLSearchParams(location.hash.slice(1)).get('add');
  if (add && /^[a-z0-9_]{3,24}$/.test(add) && add !== state.me.username) {
    S.ensureContact(add);
    history.replaceState(null, '', location.pathname);
    openChat(add);
  }
}

function setNet(st) {
  const el = $('#netState');
  const text = { online: '', reconnecting: 'Переподключение…', offline: 'Нет сети — сообщения уйдут позже', taken: 'Ник занят на другом устройстве' }[st];
  el.textContent = text ?? 'Подключение…';
  el.classList.toggle('show', !!text);
  $('#app').classList.toggle('net-ok', st === 'online');
}

// ---------- статическая разметка ----------
function paintStatic() {
  $('#menuBtn').innerHTML = ic('menu');
  $('#searchIc').innerHTML = ic('search');
  $('#fab').innerHTML = ic('pencil');
  $('#backBtn').innerHTML = ic('back');
  $('#audioBtn').innerHTML = ic('phone');
  $('#videoBtn').innerHTML = ic('video');
  $('#emojiBtn').innerHTML = ic('smile');
  $('#attachBtn').innerHTML = ic('attach');
  $('#sendBtn').innerHTML = ic('mic') + ic('send');
  $('#recCancel').innerHTML = ic('trash');
  $('#recSend').innerHTML = ic('send');
  $('#replyClose').innerHTML = ic('close');
  $('#replyIc').innerHTML = ic('reply');
  const em = '😀 😂 🥹 😍 😘 😎 🤔 😴 😭 😡 👍 👎 👏 🙏 💪 🔥 ❤️ 💔 ✨ 🎉 ✅ ❌ 👀 🤝 😅 🙂 😉 😇 🤩 🥳 😢 😱 🤯 🙈 💯 ⭐ ☕ 🍕 🎁 📞 📷 🎧 💬 🌙 ☀️ 🌹 🚀 💸'.split(' ');
  $('#emoji').innerHTML = em.map((e) => `<button>${e}</button>`).join('');
}

// ---------- онбординг ----------
function onboarding() {
  openModal(`
    <div class="logo-big">${logoSvg()}</div>
    <h2>Добро пожаловать в Xabar</h2>
    <p class="muted">Быстрый мессенджер прямо в браузере: сообщения, голосовые и звонки идут напрямую между устройствами.</p>
    <label>Ваше имя<input id="obName" maxlength="40" placeholder="Например, Отабек" autocomplete="name"></label>
    <label>Ник (по нему вас найдут)<div class="at"><span>@</span><input id="obUser" maxlength="24" placeholder="otabek" autocapitalize="off" spellcheck="false"></div></label>
    <small class="muted">Латиница, цифры и _ — от 3 до 24 знаков</small>
    <button class="btn primary" id="obGo">Начать</button>`, false);
  const tr = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'j', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'x', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ы: 'i', э: 'e', ю: 'yu', я: 'ya' };
  let touched = false;
  $('#obUser').addEventListener('input', () => (touched = true));
  $('#obName').addEventListener('input', (e) => {
    if (touched) return;
    const base = [...e.target.value.toLowerCase()].map((c) => tr[c] ?? c).join('').replace(/[^a-z0-9_]/g, '').slice(0, 16);
    $('#obUser').value = base ? base + (Math.floor(Math.random() * 900) + 100) : '';
  });
  $('#obGo').onclick = () => {
    const name = $('#obName').value.trim();
    const u = $('#obUser').value.trim().toLowerCase();
    if (!name) return toast('Введите имя');
    if (!/^[a-z0-9_]{3,24}$/.test(u)) return toast('Ник: латиница, цифры и _, 3–24 знака');
    S.saveMe(u, name, Math.floor(Math.random() * 8));
    state.me = S.getMe();
    closeModal();
    start();
  };
  setTimeout(() => $('#obName').focus(), 50);
}

// ---------- список чатов ----------
function preview(c) {
  if (!c.mkind) return c.self || c.username === state.me.username ? 'Сохраняйте сюда заметки и файлы' : 'Нет сообщений';
  if (S.isTyping(c.username)) return '<span class="accent">печатает…</span>';
  const you = c.mmine ? '<span class="you">Вы: </span>' : '';
  if (c.mkind === 'voice') return you + '🎤 Голосовое сообщение';
  if (c.mkind === 'image') return you + '🖼 Фото' + (c.mtext ? ', ' + esc(c.mtext) : '');
  if (c.mkind === 'call') return callText(JSON.parse(c.mmeta || '{}'), c.mmine);
  return you + esc(c.mtext);
}

function renderList() {
  const q = $('#q').value.trim().toLowerCase();
  const me = state.me.username;
  const rows = S.chatList().filter((c) => !q || (c.name || '').toLowerCase().includes(q) || c.username.includes(q));
  $('#chats').innerHTML =
    rows
      .map((c) => {
        const self = c.username === me;
        const name = self ? 'Избранное' : c.name;
        const ava = self ? `<div class="ava saved">${ic('bookmark')}</div>` : avatar(c.name, c.color);
        const online = !self && state.net?.isOnline(c.username);
        const tick = c.mmine && c.mkind !== 'call' && !self ? statusIcon(c.mstatus) : '';
        return `<li class="chat-item ${state.open === c.username ? 'active' : ''}" data-u="${esc(c.username)}">
          <div class="ava-wrap">${ava}${online ? '<i class="dot"></i>' : ''}</div>
          <div class="ci-body">
            <div class="ci-top"><b>${esc(name)}</b><span class="ci-time">${tick}${listTime(c.mts || c.added)}</span></div>
            <div class="ci-bottom"><span class="ci-prev">${preview({ ...c, self })}</span>${c.unread ? `<span class="badge">${c.unread}</span>` : ''}</div>
          </div></li>`;
      })
      .join('') || `<li class="empty-list">Ничего не найдено.<br>Нажмите ✎, чтобы начать чат по нику.</li>`;
  const total = rows.reduce((a, c) => a + (c.unread || 0), 0);
  document.title = total ? `(${total}) Xabar` : 'Xabar';
  navigator.setAppBadge && (total ? navigator.setAppBadge(total) : navigator.clearAppBadge()).catch?.(() => {});
}

const statusIcon = (s) => `<span class="st s${s}">${ic(s === 0 ? 'clock' : s === 1 ? 'check' : 'check2')}</span>`;

function callText(meta, mine) {
  const kind = meta.video ? 'Видеозвонок' : 'Звонок';
  if (meta.st === 'ok') return `${mine ? '↗' : '↙'} ${kind} · ${dur(meta.dur || 0)}`;
  return { missed: `Пропущенный ${kind.toLowerCase()}`, declined: `${kind} отклонён`, noanswer: `${kind}: нет ответа`, busy: `${kind}: занято` }[meta.st] || kind;
}

// ---------- чат ----------
function openChat(u) {
  if (!state.me) return;
  const wasOpen = state.open;
  state.open = u;
  replyTo = null;
  $('#replyBar').classList.remove('show');
  $('#app').classList.add('open');
  $('#chat').classList.add('show');
  $('#empty').classList.add('hide');
  if (!wasOpen && matchMedia('(max-width: 820px)').matches) history.pushState({ chat: u }, '');
  renderHead();
  renderMessages();
  S.markRead(u);
  renderList();
  state.net?.connect(u);
  if (!matchMedia('(max-width: 820px)').matches) $('#input').focus();
}

function closeChat() {
  state.open = null;
  $('#app').classList.remove('open');
  renderList();
}

function renderHead() {
  const u = state.open;
  if (!u) return;
  const c = S.contact(u);
  const self = u === state.me.username;
  $('#headAva').innerHTML = self ? `<div class="ava saved">${ic('bookmark')}</div>` : avatar(c.name, c.color);
  $('#headName').textContent = c.name;
  const online = state.net?.isOnline(u);
  const st = self ? 'заметки для себя' : S.isTyping(u) ? 'печатает…' : online ? 'в сети' : lastSeen(c.last_seen);
  $('#headStatus').textContent = st;
  $('#headStatus').classList.toggle('accent', !self && (online || S.isTyping(u)));
  $('#audioBtn').hidden = $('#videoBtn').hidden = self;
}

function bubble(m) {
  const mine = !!m.mine;
  let body = '';
  if (m.reply_to) {
    const r = S.message(m.reply_to);
    const who = r ? (r.mine ? 'Вы' : S.contact(r.chat).name) : '';
    const txt = !r ? 'Сообщение удалено' : r.kind === 'voice' ? '🎤 Голосовое' : r.kind === 'image' ? '🖼 Фото' : esc(r.text).slice(0, 90);
    body += `<div class="quote" data-jump="${esc(m.reply_to)}"><b>${esc(who)}</b><span>${txt}</span></div>`;
  }
  if (m.kind === 'call') {
    const meta = JSON.parse(m.meta || '{}');
    const bad = meta.st !== 'ok';
    return `<div class="msg ${mine ? 'out' : 'in'} call-msg" data-id="${m.id}"><div class="bubble">
      <span class="call-ic ${bad ? 'bad' : ''}">${ic(meta.video ? 'video' : 'phone')}</span>
      <div><b>${callText(meta, mine)}</b><small>${hm(m.ts)}</small></div></div></div>`;
  }
  if (m.kind === 'image') body += `<div class="img" data-media="${m.id}"><div class="img-ph"></div></div>`;
  if (m.kind === 'voice') {
    const wave = JSON.parse(m.wave || '[]');
    body += `<div class="voice" data-media="${m.id}">
      <button class="vplay" aria-label="Слушать">${ic('play')}</button>
      <div class="wave">${wave.map((h) => `<i style="height:${h}px"></i>`).join('')}</div>
      <span class="vdur">${dur(m.duration || 0)}</span></div>`;
  }
  if (m.text) body += `<div class="text">${linkify(m.text)}</div>`;
  const meta = `<span class="meta">${hm(m.ts)}${mine && m.chat !== state.me.username ? statusIcon(m.status) : ''}</span>`;
  const only = m.kind === 'text' && [...m.text].length <= 3 && /^\p{Extended_Pictographic}+$/u.test(m.text.replace(/️/g, ''));
  return `<div class="msg ${mine ? 'out' : 'in'} ${only ? 'jumbo' : ''}" data-id="${m.id}"><div class="bubble">${body}${meta}</div></div>`;
}

function withDays(list, prevTs) {
  let html = '';
  let last = prevTs ? new Date(prevTs).toDateString() : null;
  for (const m of list) {
    const d = new Date(m.ts).toDateString();
    if (d !== last) html += `<div class="day"><span>${dayLabel(m.ts)}</span></div>`;
    last = d;
    html += bubble(m);
  }
  return html;
}

function renderMessages() {
  const box = $('#msgs');
  const list = S.messages(state.open);
  box.innerHTML = list.length
    ? withDays(list)
    : `<div class="no-msgs">${state.open === state.me.username ? 'Пишите себе заметки — они хранятся в SQLite на этом устройстве.' : 'Сообщений пока нет.<br>Скажите «Привет» 👋'}</div>`;
  box.dataset.first = list[0]?.ts || '';
  hydrate(box);
  box.scrollTop = box.scrollHeight;
}

function loadOlder() {
  const box = $('#msgs');
  const first = Number(box.dataset.first);
  if (!first || box.dataset.loading) return;
  const older = S.messages(state.open, first, 60);
  if (!older.length) return (box.dataset.first = '');
  box.dataset.loading = '1';
  const h = box.scrollHeight;
  box.querySelector('.day')?.remove();
  box.insertAdjacentHTML('afterbegin', withDays(older));
  const firstDay = new Date(first).toDateString();
  const dupe = $$('.day', box).filter((d, i, a) => i > 0 && d.textContent === dayLabel(first) && new Date(first).toDateString() === firstDay);
  dupe.slice(1).forEach((d) => d.remove());
  box.dataset.first = older[0].ts;
  hydrate(box);
  box.scrollTop = box.scrollHeight - h;
  delete box.dataset.loading;
}

async function mediaUrl(id) {
  if (urls.has(id)) return urls.get(id);
  const blob = await media.get(id);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  urls.set(id, url);
  return url;
}

function hydrate(root) {
  $$('.img[data-media]:not(.ok)', root).forEach(async (el) => {
    el.classList.add('ok');
    const url = await mediaUrl(el.dataset.media);
    el.innerHTML = url ? `<img src="${url}" alt="Фото" loading="lazy">` : '<div class="img-ph">Фото недоступно</div>';
  });
}

function appendMessage(id) {
  const m = S.message(id);
  if (!m || m.chat !== state.open) return;
  const box = $('#msgs');
  box.querySelector('.no-msgs')?.remove();
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160 || m.mine;
  const prev = $$('.msg', box).pop();
  const prevTs = prev ? S.message(prev.dataset.id)?.ts : null;
  box.insertAdjacentHTML('beforeend', withDays([m], prevTs));
  if (!box.dataset.first) box.dataset.first = m.ts;
  hydrate(box);
  if (near) box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
}

// ---------- голосовые ----------
let playing = null;
async function togglePlay(el) {
  const id = el.dataset.media;
  if (playing && playing.id === id) {
    playing.audio.paused ? playing.audio.play() : playing.audio.pause();
    return;
  }
  if (playing) playing.audio.pause();
  const url = await mediaUrl(id);
  if (!url) return toast('Аудио недоступно');
  const audio = new Audio(url);
  const bars = $$('.wave i', el);
  const btn = el.querySelector('.vplay');
  const d = el.querySelector('.vdur');
  const total = Number(S.message(id)?.duration) || 0;
  playing = { id, audio };
  audio.onplay = () => (btn.innerHTML = ic('pause'));
  audio.onpause = () => (btn.innerHTML = ic('play'));
  audio.ontimeupdate = () => {
    const p = audio.currentTime / (isFinite(audio.duration) ? audio.duration : total || 1);
    bars.forEach((b, i) => b.classList.toggle('on', i / bars.length < p));
    d.textContent = dur(audio.currentTime);
  };
  audio.onended = () => {
    bars.forEach((b) => b.classList.remove('on'));
    d.textContent = dur(total);
    playing = null;
  };
  audio.play().catch(() => toast('Не удалось воспроизвести'));
}

let recHold = 0;
async function recordStart() {
  if (isRecording()) return;
  try {
    await startRec((lvl, t) => {
      $('#recTime').textContent = dur(t);
      const w = $('#recWave');
      w.insertAdjacentHTML('beforeend', `<i style="height:${Math.max(3, lvl * 26)}px"></i>`);
      if (w.children.length > 60) w.firstElementChild.remove();
    });
  } catch {
    return toast('Нет доступа к микрофону');
  }
  $('#recWave').innerHTML = '';
  $('#composer').classList.add('recording');
}

async function recordStop(send) {
  $('#composer').classList.remove('recording');
  const r = await stopRec(send);
  if (!r) return send && toast('Слишком короткое — удерживайте дольше');
  await S.sendMessage(state.open, { kind: 'voice', blob: r.blob, mime: r.mime, duration: r.duration, wave: r.wave, reply: takeReply() });
}

// ---------- композер ----------
function takeReply() {
  const r = replyTo;
  replyTo = null;
  $('#replyBar').classList.remove('show');
  return r;
}

function syncSend() {
  const has = $('#input').value.trim().length > 0;
  $('#sendBtn').classList.toggle('has-text', has);
  const ta = $('#input');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 160) + 'px';
}

async function sendText() {
  const ta = $('#input');
  const text = ta.value.trim();
  if (!text || !state.open) return;
  ta.value = '';
  syncSend();
  await S.sendMessage(state.open, { text, reply: takeReply() });
}

function setReply(id) {
  const m = S.message(id);
  if (!m) return;
  replyTo = id;
  $('#replyWho').textContent = m.mine ? 'Вы' : S.contact(m.chat).name;
  $('#replyText').textContent = m.kind === 'voice' ? '🎤 Голосовое' : m.kind === 'image' ? '🖼 Фото' : m.text;
  $('#replyBar').classList.add('show');
  $('#input').focus();
}

// ---------- контекстное меню ----------
function showCtx(id, x, y) {
  const m = S.message(id);
  if (!m || m.kind === 'call') return;
  const items = [['reply', 'Ответить'], m.text && ['copy', 'Копировать'], ['trash', 'Удалить у меня'], m.mine && m.chat !== state.me.username && ['trash', 'Удалить у всех', 'both']].filter(Boolean);
  const el = $('#ctx');
  el.innerHTML = items.map(([i, t, k]) => `<button data-k="${k || i}">${ic(i)}${t}</button>`).join('');
  el.classList.add('show');
  const r = el.getBoundingClientRect();
  el.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
  el.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
  el.onclick = (e) => {
    const k = e.target.closest('button')?.dataset.k;
    hideCtx();
    if (k === 'reply') setReply(id);
    if (k === 'copy') navigator.clipboard?.writeText(m.text).then(() => toast('Скопировано'));
    if (k === 'trash') S.deleteMessage(id, false);
    if (k === 'both') S.deleteMessage(id, true);
  };
}
const hideCtx = () => $('#ctx').classList.remove('show');

// ---------- модалки ----------
function openModal(html, closable = true) {
  $('#modalBox').innerHTML = html;
  $('#modal').classList.add('show');
  $('#modal').dataset.closable = closable ? '1' : '';
}
const closeModal = () => $('#modal').classList.remove('show');

function newChat() {
  const link = `${location.origin}${location.pathname}#add=${state.me.username}`;
  openModal(`
    <h2>Новый чат</h2>
    <label>Ник собеседника<div class="at"><span>@</span><input id="ncUser" placeholder="username" autocapitalize="off" spellcheck="false"></div></label>
    <button class="btn primary" id="ncGo">Открыть чат</button>
    <div class="share-card">
      <div class="muted">Ваш ник</div><b class="big">@${esc(state.me.username)}</b>
      <button class="btn ghost" id="ncShare">${ic('share')} Поделиться ссылкой</button>
    </div>`);
  const go = () => {
    const u = $('#ncUser').value.trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9_]{3,24}$/.test(u)) return toast('Неверный ник');
    S.ensureContact(u);
    closeModal();
    openChat(u);
  };
  $('#ncGo').onclick = go;
  $('#ncUser').onkeydown = (e) => e.key === 'Enter' && go();
  $('#ncShare').onclick = async () => {
    const data = { title: 'Xabar', text: `Напиши мне в Xabar: @${state.me.username}`, url: link };
    try {
      if (navigator.share) await navigator.share(data);
      else {
        await navigator.clipboard.writeText(link);
        toast('Ссылка скопирована');
      }
    } catch {}
  };
  setTimeout(() => $('#ncUser').focus(), 50);
}

function settings() {
  const me = state.me;
  const standalone = matchMedia('(display-mode: standalone)').matches;
  openModal(`
    <div class="profile">${avatar(me.name, me.color, 'xl')}<div><b class="big">${esc(me.name)}</b><div class="muted">@${esc(me.username)}</div></div></div>
    <label>Имя<input id="stName" maxlength="40" value="${esc(me.name)}"></label>
    <div class="colors">${[0, 1, 2, 3, 4, 5, 6, 7].map((i) => `<button data-c="${i}" class="${i === me.color ? 'sel' : ''}">${avatar('', i, 'sm')}</button>`).join('')}</div>
    <div class="rows">
      <button class="row" id="stTheme">${ic('moon')}<span>Тёмная тема</span><i class="switch ${document.documentElement.dataset.theme === 'dark' ? 'on' : ''}"></i></button>
      <button class="row" id="stNotif">${ic('bell')}<span>Уведомления</span><i class="switch ${window.Notification?.permission === 'granted' ? 'on' : ''}"></i></button>
      ${standalone ? '' : `<button class="row" id="stInstall">${ic('install')}<span>Установить приложение</span></button>`}
      <button class="row" id="stExport">${ic('download')}<span>Скачать базу (.sqlite)</span></button>
      <label class="row">${ic('upload')}<span>Загрузить базу</span><input type="file" id="stImport" accept=".sqlite,.db,application/octet-stream" hidden></label>
      <button class="row danger" id="stWipe">${ic('trash')}<span>Выйти и стереть данные</span></button>
    </div>
    <p class="muted small">Все чаты хранятся в SQLite на этом устройстве. Сервера с вашими сообщениями нет.</p>`);
  $('#stName').onchange = (e) => {
    const name = e.target.value.trim();
    if (!name) return;
    S.saveMe(me.username, name, me.color);
    state.me = S.getMe();
    state.net.me = state.me;
    toast('Имя сохранено');
  };
  $$('.colors button').forEach((b) => (b.onclick = () => {
    S.saveMe(me.username, state.me.name, Number(b.dataset.c));
    state.me = S.getMe();
    state.net.me = state.me;
    settings();
  }));
  $('#stTheme').onclick = () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    settings();
  };
  $('#stNotif').onclick = async () => {
    if (!window.Notification) return toast('Уведомления не поддерживаются');
    const p = await Notification.requestPermission();
    toast(p === 'granted' ? 'Уведомления включены' : 'Разрешите уведомления в настройках браузера');
    settings();
  };
  $('#stInstall') && ($('#stInstall').onclick = install);
  $('#stExport').onclick = () => {
    const blob = new Blob([exportBytes()], { type: 'application/x-sqlite3' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `xabar-${me.username}.sqlite` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  $('#stImport').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      await importBytes(new Uint8Array(await f.arrayBuffer()));
      location.reload();
    } catch (err) {
      toast(err.message || 'Не удалось загрузить базу');
    }
  };
  $('#stWipe').onclick = async () => {
    if (!confirm('Стереть все чаты и профиль с этого устройства?')) return;
    state.net?.stop();
    await wipe();
    location.reload();
  };
}

async function install() {
  if (installEvt) {
    installEvt.prompt();
    const r = await installEvt.userChoice;
    if (r.outcome === 'accepted') toast('Xabar установлен');
    installEvt = null;
    return;
  }
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  toast(ios ? 'Safari: «Поделиться» → «На экран Домой»' : 'Chrome: меню ⋮ → «Установить приложение»');
}

function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('theme', t);
  $('meta[name=theme-color]').content = t === 'dark' ? '#17181d' : '#ffffff';
}

function notify(title, body, u) {
  blip();
  if (!document.hidden || window.Notification?.permission !== 'granted') return;
  const opts = { body, tag: 'xabar-' + u, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', data: { u } };
  if (swReg) swReg.showNotification(title, opts);
  else new Notification(title, opts);
}

const logoSvg = () => `<svg viewBox="0 0 64 64"><defs><linearGradient id="lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8f7dff"/><stop offset="1" stop-color="#4f9bff"/></linearGradient></defs><rect width="64" height="64" rx="18" fill="url(#lg)"/><path d="M17 22a7 7 0 0 1 7-7h16a7 7 0 0 1 7 7v12a7 7 0 0 1-7 7h-9l-9 7v-7.5A7 7 0 0 1 17 34z" fill="#fff"/><circle cx="26" cy="28" r="2.6" fill="#6f72ff"/><circle cx="32" cy="28" r="2.6" fill="#6f72ff"/><circle cx="38" cy="28" r="2.6" fill="#6f72ff"/></svg>`;

// ---------- события ----------
function wireUi() {
  $('#chats').addEventListener('click', (e) => {
    const li = e.target.closest('.chat-item');
    if (li) openChat(li.dataset.u);
  });
  $('#q').addEventListener('input', renderList);
  $('#fab').onclick = newChat;
  $('#menuBtn').onclick = settings;
  $('#backBtn').onclick = () => (history.state?.chat ? history.back() : closeChat());
  window.addEventListener('popstate', () => state.open && closeChat());
  $('#audioBtn').onclick = () => startCall(state.open, false);
  $('#videoBtn').onclick = () => startCall(state.open, true);
  $('#modal').addEventListener('click', (e) => e.target.id === 'modal' && $('#modal').dataset.closable && closeModal());

  const ta = $('#input');
  ta.addEventListener('input', () => {
    syncSend();
    if (state.open && state.open !== state.me.username && Date.now() - lastTypingSent > 2500) {
      lastTypingSent = Date.now();
      state.net?.send(state.open, { t: 'typing' });
    }
  });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !matchMedia('(pointer: coarse)').matches) {
      e.preventDefault();
      sendText();
    }
  });

  const sb = $('#sendBtn');
  sb.addEventListener('pointerdown', (e) => {
    if (sb.classList.contains('has-text')) return;
    e.preventDefault();
    recHold = Date.now();
    recordStart();
  });
  sb.addEventListener('pointerup', () => {
    if (sb.classList.contains('has-text')) return sendText();
    if (isRecording() && Date.now() - recHold > 450) recordStop(true);
  });
  sb.addEventListener('contextmenu', (e) => e.preventDefault());
  $('#recSend').onclick = () => recordStop(true);
  $('#recCancel').onclick = () => recordStop(false);

  $('#attachBtn').onclick = () => $('#file').click();
  $('#file').onchange = async (e) => {
    const files = [...e.target.files].filter((f) => f.type.startsWith('image/')).slice(0, 10);
    e.target.value = '';
    for (const f of files) {
      try {
        const { blob, w, h } = await compressImage(f);
        await S.sendMessage(state.open, { kind: 'image', blob, mime: 'image/jpeg', meta: { w, h }, reply: takeReply() });
      } catch {
        toast('Не удалось прочитать картинку');
      }
    }
  };

  $('#emojiBtn').onclick = (e) => {
    e.stopPropagation();
    $('#emoji').classList.toggle('show');
  };
  $('#emoji').onclick = (e) => {
    if (e.target.tagName !== 'BUTTON') return;
    ta.setRangeText(e.target.textContent, ta.selectionStart, ta.selectionEnd, 'end');
    syncSend();
    ta.focus();
  };
  document.addEventListener('click', (e) => {
    if (!e.target.closest('#emoji,#emojiBtn')) $('#emoji').classList.remove('show');
    if (!e.target.closest('#ctx')) hideCtx();
  });
  $('#replyClose').onclick = () => {
    replyTo = null;
    $('#replyBar').classList.remove('show');
  };

  const box = $('#msgs');
  box.addEventListener('scroll', () => box.scrollTop < 120 && loadOlder(), { passive: true });
  box.addEventListener('click', (e) => {
    const v = e.target.closest('.voice');
    if (v && e.target.closest('.vplay, .wave')) return togglePlay(v);
    const img = e.target.closest('.img img');
    if (img) {
      $('#viewer').innerHTML = `<img src="${img.src}" alt="">`;
      return $('#viewer').classList.add('show');
    }
    const q = e.target.closest('.quote');
    if (q) {
      const t = box.querySelector(`[data-id="${CSS.escape(q.dataset.jump)}"]`);
      if (t) {
        t.scrollIntoView({ block: 'center', behavior: 'smooth' });
        t.classList.add('flash');
        setTimeout(() => t.classList.remove('flash'), 1200);
      }
    }
  });
  box.addEventListener('dblclick', (e) => {
    const m = e.target.closest('.msg');
    if (m && !matchMedia('(pointer: coarse)').matches) setReply(m.dataset.id);
  });
  box.addEventListener('contextmenu', (e) => {
    const m = e.target.closest('.msg');
    if (!m) return;
    e.preventDefault();
    showCtx(m.dataset.id, e.clientX, e.clientY);
  });
  let lp;
  box.addEventListener('touchstart', (e) => {
    const m = e.target.closest('.msg');
    if (!m) return;
    const t = e.touches[0];
    lp = setTimeout(() => showCtx(m.dataset.id, t.clientX, t.clientY), 520);
  }, { passive: true });
  ['touchend', 'touchmove', 'touchcancel'].forEach((ev) => box.addEventListener(ev, () => clearTimeout(lp), { passive: true }));
  $('#viewer').onclick = () => $('#viewer').classList.remove('show');

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.open) {
      S.markRead(state.open);
      renderList();
    }
  });
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    installEvt = e;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if ($('#viewer').classList.contains('show')) return $('#viewer').classList.remove('show');
      if ($('#modal').classList.contains('show') && $('#modal').dataset.closable) return closeModal();
      if (state.open && !inCall()) closeChat();
    }
  });

  bus.addEventListener('contacts', () => state.me && renderList());
  bus.addEventListener('presence', (e) => {
    renderList();
    if (e.detail === state.open) renderHead();
  });
  bus.addEventListener('typing', (e) => {
    renderList();
    if (e.detail === state.open) renderHead();
  });
  bus.addEventListener('message', (e) => {
    const { u, id, incoming } = e.detail;
    if (u === state.open) appendMessage(id);
    renderList();
    if (u === state.open) renderHead();
    if (incoming && (document.hidden || state.open !== u)) {
      const m = S.message(id);
      notify(S.contact(u).name, m.kind === 'voice' ? '🎤 Голосовое сообщение' : m.kind === 'image' ? '🖼 Фото' : m.text, u);
    }
  });
  bus.addEventListener('status', (e) => {
    if (e.detail.u !== state.open) return renderList();
    for (const id of e.detail.ids) {
      const el = $(`#msgs [data-id="${CSS.escape(id)}"] .st`);
      const m = S.message(id);
      if (el && m) el.outerHTML = statusIcon(m.status);
    }
    renderList();
  });
  bus.addEventListener('deleted', (e) => {
    if (e.detail.u === state.open) $(`#msgs [data-id="${CSS.escape(e.detail.id)}"]`)?.remove();
    renderList();
  });
  bus.addEventListener('signal', (e) => onSignal(e.detail.u, e.detail.d));
  window.addEventListener('beforeunload', () => flush());
}

wireUi();
boot();
