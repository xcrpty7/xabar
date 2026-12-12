// Центр: шапка, сообщения в стиле Discord, композер, голосовые, участники сервера.
import * as S from '../store.js';
import * as R from '../rooms.js';
import { media } from '../db.js';
import { $, $$, esc, ic, avatar, hm, dur, dayLabel, lastSeen, toast, linkify, compressImage, nameColor } from '../util.js';
import { startRec, stopRec, isRecording } from '../media.js';
import { ui, isMobile, isTouch } from './state.js';
import { callText } from './nav.js';
import * as M from './modals.js';

const { state } = S;
const urls = new Map();
let replyTo = null;
let lastTyping = 0;
let recView = null;
let recHold = 0;
let recStarting = false; // идёт getUserMedia: второй pointerdown не стартует запись
let recAbort = false; // отпустили кнопку / сменили беседу, пока шёл getUserMedia
let stick = true;

const EMOJI = '😀 😂 🥹 😍 😘 😎 🤔 😴 😭 😡 👍 👎 👏 🙏 💪 🔥 ❤️ 💔 ✨ 🎉 ✅ ❌ 👀 🤝 😅 🙂 😉 😇 🤩 🥳 😢 😱 🤯 🙈 💯 ⭐ ☕ 🍕 🎁 📞 📷 🎧 💬 🌙 ☀️ 🌹 🚀 💸'.split(' ');

const authorOf = (m) => m.author || (m.mine ? state.me.username : m.chat);

// ---------- шапка, баннер, раскладка ----------
export function renderHead() {
  const v = ui.view;
  const main = $('#main');
  const room = R.current();
  const stageDm = v?.type === 'dm' && room?.kind === 'dm' && room.peer === v.id;
  main.className = `main ${v ? 'mode-' + v.type : 'mode-none'} ${stageDm || v?.type === 'voice' ? 'has-stage' : ''} ${ui.showMembers && v?.type === 'ch' ? 'show-members' : ''}`;
  $('#empty').innerHTML = v ? '' : `<div class="empty-card">${ic('people')}<b>Выберите беседу или канал</b><span>Сообщения, голосовые, звонки и демонстрация экрана — напрямую между устройствами.</span></div>`;
  if (!v) return ($('#mainHead').innerHTML = '');
  const back = `<button class="icon-btn back" data-hact="back" aria-label="Назад">${ic('back')}</button>`;
  if (v.type === 'dm') {
    const c = S.contact(v.id);
    const self = v.id === state.me.username;
    const online = !self && state.net?.isOnline(v.id);
    const typing = S.typers(v).length;
    const status = self ? 'заметки для себя' : typing ? 'печатает…' : online ? 'в сети' : lastSeen(c.last_seen);
    const inCall = stageDm;
    $('#mainHead').innerHTML = `${back}
      <div class="h-title">${self ? ic('bookmark', 'h-ic') : ic('at', 'h-ic')}<b>${esc(self ? 'Избранное' : c.name)}</b>${self ? '' : `<i class="dot ${online ? 'on' : ''}"></i>`}<small class="${online || typing ? 'accent' : ''}">${esc(status)}</small></div>
      ${self ? '' : `
      <button class="icon-btn ${inCall ? 'active' : ''}" data-hact="call" title="Голосовой звонок">${ic('phone')}</button>
      <button class="icon-btn" data-hact="video" title="Видеозвонок">${ic('video')}</button>
      <button class="icon-btn" data-hact="safety" title="Код безопасности">${ic('shield')}</button>`}`;
    $('#input').placeholder = self ? 'Заметка для себя' : `Написать @${c.name}`;
  } else {
    const ch = S.channel(v.id);
    if (!ch) return;
    $('#mainHead').innerHTML = `${back}
      <div class="h-title">${ic(v.type === 'voice' ? 'volume' : 'hash', 'h-ic')}<b>${esc(ch.name)}</b><small>${esc(S.group(ch.gid)?.name || '')}</small></div>
      <button class="icon-btn" data-hact="invite" title="Пригласить">${ic('personAdd')}</button>
      ${v.type === 'ch' ? `<button class="icon-btn ${ui.showMembers ? 'active' : ''}" data-hact="members" title="Участники">${ic('people')}</button>` : ''}`;
    $('#input').placeholder = `Написать в #${ch.name}`;
  }
}

export function renderBanner() {
  const v = ui.view;
  let html = '';
  if (v?.type === 'dm' && v.id !== state.me.username && S.contact(v.id).key_warn) {
    html = `<div class="bn warn">${ic('warning')}<span>Ключ @${esc(v.id)} сменился — возможно, это другой человек. Отправка остановлена.</span><button data-bact="trust">Доверять</button></div>`;
  } else if (ui.netStatus === 'offline') {
    html = `<div class="bn">${ic('warning')}<span>Нет интернета — сообщения уйдут, когда связь вернётся.</span></div>`;
  } else if (ui.netStatus === 'taken') {
    html = `<div class="bn warn">${ic('warning')}<span>Ник @${esc(state.me.username)} сейчас занят другим устройством. Пробуем снова…</span></div>`;
  }
  $('#banner').innerHTML = html;
}

// ---------- сообщения ----------
function sameGroup(prev, m) {
  if (!prev || prev.kind === 'call' || m.kind === 'call' || m.reply_to) return false;
  return authorOf(prev) === authorOf(m) && m.ts - prev.ts < 7 * 60e3 && new Date(prev.ts).toDateString() === new Date(m.ts).toDateString();
}

function wave(m) {
  try {
    const a = JSON.parse(m.wave || '[]');
    return (Array.isArray(a) ? a : []).slice(0, 64).map((h) => `<i style="height:${Math.max(2, Math.min(28, Number(h) | 0))}px"></i>`).join('');
  } catch {
    return '';
  }
}

const statusIcon = (s) => `<span class="st s${s | 0}" title="${['Отправляется', 'Доставлено', 'Прочитано'][s | 0]}">${ic(s === 0 ? 'clock' : s === 1 ? 'check' : 'check2')}</span>`;

function when(ts) {
  const d = new Date(ts);
  const today = new Date().toDateString() === d.toDateString();
  return today ? `Сегодня в ${hm(ts)}` : `${d.toLocaleDateString('ru-RU')} ${hm(ts)}`;
}

function row(m, prev) {
  const id = esc(m.id);
  const author = authorOf(m);
  const c = S.contact(author);
  if (m.kind === 'call') {
    let meta = {};
    try {
      meta = JSON.parse(m.meta || '{}');
    } catch {}
    const bad = meta.st !== 'ok';
    return `<div class="msg sys" data-id="${id}"><span class="sys-ic ${bad ? 'bad' : ''}">${ic(meta.video ? 'video' : 'phone')}</span><span><b>${esc(c.name)}</b> — ${esc(callText(meta, m.mine))}</span><time>${when(m.ts)}</time></div>`;
  }
  const cont = sameGroup(prev, m);
  let body = '';
  if (m.reply_to) {
    const r = S.message(m.reply_to);
    const rc = r ? S.contact(authorOf(r)) : null;
    const txt = !r ? 'Сообщение удалено' : r.kind === 'voice' ? '🎤 Голосовое' : r.kind === 'image' ? '🖼 Фото' : esc(r.text).slice(0, 120);
    body += `<div class="m-reply" data-jump="${esc(m.reply_to)}">${rc ? avatar(rc.name, rc.color, 'xxs') + `<b style="color:${nameColor(rc.color)}">${esc(rc.name)}</b>` : ''}<span>${txt}</span></div>`;
  }
  if (!cont) body += `<div class="m-head"><b style="color:${nameColor(c.color)}" data-user="${esc(author)}">${esc(c.self ? state.me.name : c.name)}</b><time>${when(m.ts)}</time></div>`;
  if (m.kind === 'image') {
    let ar = '';
    try {
      const o = JSON.parse(m.meta || '{}');
      if (o.w && o.h) ar = `style="aspect-ratio:${o.w}/${o.h}"`;
    } catch {}
    body += `<div class="img" data-media="${id}" ${ar}></div>`;
  }
  if (m.kind === 'voice') {
    body += `<div class="voice" data-media="${id}"><button class="vplay" aria-label="Слушать">${ic('play')}</button><div class="wave">${wave(m)}</div><span class="vdur">${dur(Number(m.duration) || 0)}</span></div>`;
  }
  const emojiOnly = m.kind === 'text' && [...m.text].length <= 3 && /^\p{Extended_Pictographic}+$/u.test(m.text.replace(/️/g, ''));
  if (m.text) body += `<div class="m-text ${emojiOnly ? 'jumbo' : ''}">${linkify(m.text)}</div>`;
  const dmMine = m.mine && !m.gid && m.chat !== state.me.username;
  return `<div class="msg ${cont ? 'cont' : ''} ${m.mine ? 'mine' : ''}" data-id="${id}">
    ${cont ? `<time class="m-hover">${hm(m.ts)}</time>` : `<div class="m-ava" data-user="${esc(author)}">${avatar(c.self ? state.me.name : c.name, c.self ? state.me.color : c.color)}</div>`}
    <div class="m-body">${body}${dmMine ? statusIcon(m.status) : ''}</div>
    <div class="m-tools"><button data-tool="reply" title="Ответить">${ic('reply')}</button><button data-tool="more" title="Ещё">${ic('more')}</button></div>
  </div>`;
}

function rows(list, prev) {
  let html = '';
  let p = prev || null;
  for (const m of list) {
    if (!p || new Date(p.ts).toDateString() !== new Date(m.ts).toDateString()) html += `<div class="day"><span>${dayLabel(m.ts)}</span></div>`;
    html += row(m, p);
    p = m;
  }
  return html;
}

export function renderMessages() {
  const box = $('#msgs');
  const v = ui.view;
  if (!v || v.type === 'voice') return (box.innerHTML = '');
  const key = S.chatKey(v);
  const list = S.messages(key);
  box.dataset.first = list[0]?.ts || '';
  box.dataset.key = key;
  box.innerHTML = list.length ? rows(list) : intro(v);
  hydrate(box);
  box.scrollTop = box.scrollHeight;
  stick = true;
}

function intro(v) {
  if (v.type === 'dm') {
    if (v.id === state.me.username) return `<div class="intro">${ic('bookmark', 'intro-ic')}<h2>Избранное</h2><p>Пишите себе заметки, сохраняйте фото и голосовые. Всё хранится в SQLite на этом устройстве.</p></div>`;
    const c = S.contact(v.id);
    return `<div class="intro">${avatar(c.name, c.color, 'xl')}<h2>${esc(c.name)}</h2><p>Это начало вашей беседы с <b>@${esc(v.id)}</b>. Сообщения идут напрямую между устройствами.</p></div>`;
  }
  const ch = S.channel(v.id);
  return `<div class="intro"><div class="intro-hash">${ic('hash')}</div><h2>Добро пожаловать в #${esc(ch?.name || '')}</h2><p>Это начало канала. Пригласите друзей — кнопка ${ic('personAdd', 'tiny')} вверху.</p></div>`;
}

function loadOlder() {
  const box = $('#msgs');
  const first = Number(box.dataset.first);
  if (!first || box.dataset.loading || !ui.view) return;
  const older = S.messages(S.chatKey(ui.view), first, 60);
  if (!older.length) return (box.dataset.first = '');
  box.dataset.loading = '1';
  const h = box.scrollHeight;
  // Первая дата и первая строка будут пересобраны вместе со старыми сообщениями.
  const firstMsg = S.message($('.msg', box)?.dataset.id);
  box.querySelector('.day')?.remove();
  const firstEl = $('.msg', box);
  if (firstEl && firstMsg) firstEl.outerHTML = row(firstMsg, older[older.length - 1]);
  if (firstMsg && new Date(firstMsg.ts).toDateString() !== new Date(older[older.length - 1].ts).toDateString()) {
    $('.msg', box)?.insertAdjacentHTML('beforebegin', `<div class="day"><span>${dayLabel(firstMsg.ts)}</span></div>`);
  }
  box.insertAdjacentHTML('afterbegin', rows(older));
  box.dataset.first = older[0].ts;
  hydrate(box);
  box.scrollTop = box.scrollHeight - h;
  delete box.dataset.loading;
}

export function appendMessage(id) {
  const m = S.message(id);
  const box = $('#msgs');
  if (!m || !ui.view || box.dataset.key !== S.chatKey(ui.view) || box.querySelector(`[data-id="${CSS.escape(id)}"]`)) return;
  box.querySelector('.intro')?.remove();
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 200 || m.mine;
  // Последняя строка — с конца ленты (перед ней может стоять разделитель даты), а не обход всех .msg.
  let lastEl = box.lastElementChild;
  while (lastEl && !lastEl.classList.contains('msg')) lastEl = lastEl.previousElementSibling;
  const prev = lastEl ? S.message(lastEl.dataset.id) : null;
  box.insertAdjacentHTML('beforeend', rows([m], prev));
  if (!box.dataset.first) box.dataset.first = m.ts;
  if (box.lastElementChild) hydrate(box.lastElementChild); // только вставленный узел
  if (near) requestAnimationFrame(() => (box.scrollTop = box.scrollHeight));
  else toast('Новое сообщение ↓');
}

export function updateStatus(ids) {
  for (const id of ids) {
    const el = $(`#msgs [data-id="${CSS.escape(id)}"] .st`);
    const m = el && S.message(id);
    if (m) el.outerHTML = statusIcon(m.status);
  }
}

export function removeMessage(id) {
  const el = $(`#msgs [data-id="${CSS.escape(id)}"]`);
  if (!el) return;
  const next = el.nextElementSibling;
  el.remove();
  // Следующее сообщение могло быть «продолжением» — перерисуем его с шапкой.
  if (next?.classList.contains('cont')) {
    const m = S.message(next.dataset.id);
    const prevEl = next.previousElementSibling?.classList.contains('msg') ? next.previousElementSibling : null;
    if (m) next.outerHTML = row(m, prevEl ? S.message(prevEl.dataset.id) : null);
  }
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
    el.innerHTML = url ? `<img src="${url}" alt="Фото" decoding="async">` : '<div class="img-ph">Фото недоступно</div>';
  });
}

export function renderTyping() {
  const el = $('#typing');
  if (!ui.view || ui.view.type === 'voice') return (el.innerHTML = '');
  const t = S.typers(ui.view).map((u) => S.contact(u).name);
  el.innerHTML = t.length
    ? `<span class="dots"><i></i><i></i><i></i></span><b>${esc(t.slice(0, 3).join(', '))}</b>${t.length > 1 ? ' печатают…' : ' печатает…'}`
    : '';
}

export function renderMembers() {
  const el = $('#members');
  const v = ui.view;
  if (!v || v.type !== 'ch') return (el.innerHTML = '');
  const ch = S.channel(v.id);
  if (!ch) return;
  const g = S.group(ch.gid);
  const all = S.members(ch.gid);
  const me = state.me.username;
  const on = all.filter((m) => m.username === me || state.net?.isOnline(m.username));
  const off = all.filter((m) => !on.includes(m));
  const item = (m, online) => {
    const name = m.username === me ? state.me.name : m.name || '@' + m.username;
    const color = m.username === me ? state.me.color : m.color;
    return `<li class="mem ${online ? '' : 'off'}" data-user="${esc(m.username)}">
      <div class="ava-wrap">${avatar(name, color, 'sm')}<i class="dot ${online ? 'on' : ''}"></i></div>
      <span style="color:${online ? nameColor(color) : ''}">${esc(name)}</span>${g?.owner === m.username ? '<b class="crown" title="Создатель">👑</b>' : ''}</li>`;
  };
  el.innerHTML = `<div class="cat"><span>В сети — ${on.length}</span></div><ul>${on.map((m) => item(m, true)).join('')}</ul>
    ${off.length ? `<div class="cat"><span>Не в сети — ${off.length}</span></div><ul>${off.map((m) => item(m, false)).join('')}</ul>` : ''}`;
}

// ---------- композер ----------
function takeReply() {
  const r = replyTo;
  replyTo = null;
  $('#replyBar').classList.remove('show');
  return r;
}

function syncSend() {
  const ta = $('#input');
  $('#sendBtn').classList.toggle('has-text', ta.value.trim().length > 0);
  ta.style.height = 'auto';
  // Пока чат скрыт, scrollHeight = 0 — тогда оставляем естественную высоту в одну строку.
  const h = ta.scrollHeight;
  ta.style.height = h ? Math.min(h, 200) + 'px' : '';
}

async function sendText() {
  const ta = $('#input');
  const text = ta.value.trim();
  if (!text || !ui.view) return;
  ta.value = '';
  syncSend();
  await S.sendMessage(ui.view, { text, reply: takeReply() });
}

function setReply(id) {
  const m = S.message(id);
  if (!m || m.kind === 'call') return;
  replyTo = id;
  const c = S.contact(authorOf(m));
  $('#replyBar').innerHTML = `<span>Ответ <b style="color:${nameColor(c.color)}">${esc(c.self ? state.me.name : c.name)}</b>: ${esc(m.kind === 'voice' ? '🎤 Голосовое' : m.kind === 'image' ? '🖼 Фото' : m.text).slice(0, 120)}</span><button class="icon-btn" data-ract="close" aria-label="Отменить ответ">${ic('close')}</button>`;
  $('#replyBar').classList.add('show');
  $('#input').focus();
}

async function recordStart() {
  if (recStarting || isRecording() || !ui.view) return;
  recStarting = true;
  recAbort = false;
  recView = ui.view;
  try {
    const started = await startRec((lvl, t) => {
      $('#recTime').textContent = dur(t);
      const w = $('#recWave');
      w.insertAdjacentHTML('beforeend', `<i style="height:${Math.max(3, lvl * 26)}px"></i>`);
      if (w.children.length > 80) w.firstElementChild.remove();
    });
    if (!started) return; // запись уже идёт — не трогаем её состояние
    if (recAbort) {
      recView = null;
      await stopRec(false); // отменили, пока ждали микрофон — сразу гасим поток
      return;
    }
  } catch {
    recView = null;
    return toast('Нет доступа к микрофону');
  } finally {
    recStarting = false;
  }
  $('#recWave').innerHTML = '';
  $('#composer').classList.add('recording');
}

async function recordStop(send) {
  $('#composer').classList.remove('recording');
  const target = recView;
  recView = null;
  const r = await stopRec(send);
  if (!r) return send && toast('Слишком коротко — удерживайте дольше');
  if (target) await S.sendMessage(target, { kind: 'voice', blob: r.blob, mime: r.mime, duration: r.duration, wave: r.wave, reply: takeReply() });
}

// Смена беседы: запись голосового и черновой ответ не переносятся в другой чат.
export function onViewChange(prev, next) {
  if (recStarting) recAbort = true;
  if (isRecording()) recordStop(false);
  if (prev && next && S.chatKey(prev) === S.chatKey(next)) return;
  replyTo = null;
  $('#replyBar').classList.remove('show');
  $('#emoji').classList.remove('show');
  const ta = $('#input');
  if (prev) sessionStorage.setItem('draft-' + S.chatKey(prev), ta.value);
  ta.value = next ? sessionStorage.getItem('draft-' + S.chatKey(next)) || '' : '';
  syncSend();
  if (next && next.type !== 'voice' && !isTouch()) setTimeout(() => ta.focus(), 0);
}

// ---------- голосовые: плеер ----------
let playing = null;
async function togglePlay(el) {
  const id = el.dataset.media;
  if (playing && playing.id === id) return playing.audio.paused ? playing.audio.play() : playing.audio.pause();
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
    const len = isFinite(audio.duration) ? audio.duration : total || 1;
    const p = audio.currentTime / len;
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

// ---------- контекстное меню ----------
function showCtx(id, x, y) {
  const m = S.message(id);
  if (!m || m.kind === 'call') return;
  const items = [
    ['reply', 'Ответить'],
    m.text && ['copy', 'Копировать текст'],
    ['trash', 'Удалить у меня'],
    m.mine && m.chat !== state.me.username && ['trash', 'Удалить у всех', 'both'],
  ].filter(Boolean);
  M.menu(items.map(([i, t, k]) => ({ icon: i, text: t, danger: k === 'both', run: () => {
    const kk = k || i;
    if (kk === 'reply') setReply(id);
    if (kk === 'copy') navigator.clipboard?.writeText(m.text).then(() => toast('Скопировано'));
    if (kk === 'trash') S.deleteMessage(id, false);
    if (kk === 'both') S.deleteMessage(id, true);
  } })), x, y);
}

function openViewer(src) {
  $('#viewer').innerHTML = `<img src="${src}" alt="">`;
  $('#viewer').classList.add('show');
  ui.pushLayer('viewer', () => $('#viewer').classList.remove('show'));
}

// ---------- обработчики ----------
export function initChat() {
  $('#attachBtn').innerHTML = ic('plus');
  $('#emojiBtn').innerHTML = ic('smile');
  $('#sendBtn').innerHTML = ic('mic') + ic('send');
  $('#recCancel').innerHTML = ic('trash');
  $('#recSend').innerHTML = ic('send');
  $('#emoji').innerHTML = EMOJI.map((e) => `<button>${e}</button>`).join('');

  $('#mainHead').addEventListener('click', (e) => {
    const a = e.target.closest('[data-hact]')?.dataset.hact;
    const v = ui.view;
    if (!a || !v) return;
    if (a === 'back') return ui.closeView();
    if (a === 'call') return R.current()?.peer === v.id ? null : R.callDm(v.id, false);
    if (a === 'video') return R.current()?.peer === v.id ? R.toggleCam() : R.callDm(v.id, true);
    if (a === 'safety') return M.safety(v.id);
    if (a === 'invite') return M.invite(v.gid || S.channel(v.id)?.gid);
    if (a === 'members') {
      if (matchMedia('(max-width: 1000px)').matches) return M.membersModal();
      ui.showMembers = !ui.showMembers;
      localStorage.setItem('xabar-members', ui.showMembers ? '1' : '0');
      ['head', 'members'].forEach(ui.render);
    }
  });
  $('#banner').addEventListener('click', (e) => {
    if (e.target.closest('[data-bact=trust]') && ui.view?.type === 'dm') S.trustKey(ui.view.id);
  });

  const ta = $('#input');
  ta.addEventListener('input', () => {
    syncSend();
    if (ui.view && Date.now() - lastTyping > 2500 && ta.value.trim()) {
      lastTyping = Date.now();
      S.sendTyping(ui.view);
    }
  });
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isTouch()) {
      e.preventDefault();
      sendText();
    } else if (e.key === 'ArrowUp' && !ta.value && replyTo) {
      takeReply();
    }
  });
  ta.addEventListener('paste', async (e) => {
    const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith('image/'));
    if (f) {
      e.preventDefault();
      sendImages([f]);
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
    // Короткое нажатие — режим «без удержания»: запись должна начаться, даже если разрешение ещё спрашивают.
    if (recStarting && Date.now() - recHold > 450) recAbort = true;
    if (isRecording() && Date.now() - recHold > 450) recordStop(true);
  });
  sb.addEventListener('contextmenu', (e) => e.preventDefault());
  $('#recSend').onclick = () => recordStop(true);
  $('#recCancel').onclick = () => recordStop(false);

  $('#attachBtn').onclick = () => $('#file').click();
  $('#file').onchange = (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    sendImages(files);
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
  });
  $('#replyBar').addEventListener('click', (e) => e.target.closest('[data-ract]') && takeReply());

  const box = $('#msgs');
  box.addEventListener('scroll', () => {
    stick = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    if (box.scrollTop < 200) loadOlder();
  }, { passive: true });
  // Клавиатура или новая раскладка изменили высоту — не теряем низ ленты.
  new ResizeObserver(() => stick && (box.scrollTop = box.scrollHeight)).observe(box);
  box.addEventListener('click', (e) => {
    const tool = e.target.closest('[data-tool]');
    if (tool) {
      const id = tool.closest('.msg').dataset.id;
      if (tool.dataset.tool === 'reply') return setReply(id);
      const r = tool.getBoundingClientRect();
      return showCtx(id, r.left, r.bottom);
    }
    const v = e.target.closest('.voice');
    if (v && e.target.closest('.vplay, .wave')) return togglePlay(v);
    const img = e.target.closest('.img img');
    if (img) return openViewer(img.src);
    const u = e.target.closest('[data-user]')?.dataset.user;
    if (u && u !== state.me.username) return M.profile(u);
    const q = e.target.closest('.m-reply');
    if (q) {
      const t = box.querySelector(`[data-id="${CSS.escape(q.dataset.jump)}"]`);
      if (t) {
        t.scrollIntoView({ block: 'center', behavior: 'smooth' });
        t.classList.add('flash');
        setTimeout(() => t.classList.remove('flash'), 1400);
      }
    }
  });
  box.addEventListener('contextmenu', (e) => {
    const m = e.target.closest('.msg');
    if (!m || e.target.closest('a')) return;
    e.preventDefault();
    showCtx(m.dataset.id, e.clientX, e.clientY);
  });
  let lp;
  box.addEventListener('touchstart', (e) => {
    const m = e.target.closest('.msg');
    if (!m) return;
    const t = e.touches[0];
    lp = setTimeout(() => {
      navigator.vibrate && navigator.vibrate(15);
      showCtx(m.dataset.id, t.clientX, t.clientY);
    }, 480);
  }, { passive: true });
  ['touchend', 'touchmove', 'touchcancel'].forEach((ev) => box.addEventListener(ev, () => clearTimeout(lp), { passive: true }));
  $('#viewer').onclick = () => ui.closeLayer('viewer');
  $('#members').addEventListener('click', (e) => {
    const u = e.target.closest('[data-user]')?.dataset.user;
    if (u && u !== state.me.username) M.profile(u);
  });

  // Перетаскивание картинок в чат.
  const chat = $('#chat');
  chat.addEventListener('dragover', (e) => e.preventDefault());
  chat.addEventListener('drop', (e) => {
    e.preventDefault();
    sendImages([...(e.dataTransfer?.files || [])]);
  });
}

async function sendImages(files) {
  const view = ui.view;
  if (!view || view.type === 'voice') return;
  for (const f of files.filter((x) => x.type.startsWith('image/')).slice(0, 10)) {
    try {
      const { blob, w, h } = await compressImage(f);
      await S.sendMessage(view, { kind: 'image', blob, mime: 'image/jpeg', meta: { w, h }, reply: takeReply() });
    } catch {
      toast('Не удалось прочитать картинку');
    }
  }
}

export { isMobile };
