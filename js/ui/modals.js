// Окна: вход, новая беседа, серверы и приглашения, настройки, код безопасности, меню.
import * as S from '../store.js';
import * as R from '../rooms.js';
import { exportBytes, importBytes, wipe } from '../db.js';
import { USER_RE } from '../net.js';
import { fingerprint } from '../crypto.js';
import { $, $$, esc, ic, avatar, toast, LOGO } from '../util.js';
import { ui } from './state.js';

const { state } = S;
let installEvt = null;
const MAC_DMG = 'https://github.com/xcrpty7/xabar/releases/latest/download/Xabar-arm64.dmg';
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvt = e;
});

// ---------- база окон ----------
let modalOpen = false;
function open(html, { closable = true, wide = false } = {}) {
  $('#modalBox').innerHTML = (closable ? `<button class="icon-btn m-close" data-mclose aria-label="Закрыть">${ic('close')}</button>` : '') + html;
  $('#modalBox').classList.toggle('wide', wide);
  $('#modal').classList.add('show');
  $('#modal').dataset.closable = closable ? '1' : '';
  if (closable && !modalOpen) ui.pushLayer('modal', hide);
  modalOpen = closable;
}
function hide() {
  modalOpen = false;
  $('#modal').classList.remove('show');
}
export const close = () => (modalOpen ? ui.closeLayer('modal') : hide());

document.addEventListener('click', (e) => {
  if (e.target.id === 'modal' && $('#modal').dataset.closable) close();
  if (e.target.closest('[data-mclose]')) close();
  if (!e.target.closest('#ctx')) $('#ctx').classList.remove('show');
});

const field = (id) => $('#' + id).value.trim();
const enterTo = (inputId, fn) => ($('#' + inputId).onkeydown = (e) => e.key === 'Enter' && fn());
const focusSoon = (id) => setTimeout(() => $('#' + id)?.focus(), 60);
const cleanUser = (s) => s.trim().replace(/^@/, '').toLowerCase();

// ---------- меню ----------
export function menu(items, x, y) {
  const el = $('#ctx');
  el.innerHTML = items.map((it, i) => `<button data-i="${i}" class="${it.danger ? 'danger' : ''}">${ic(it.icon)}<span>${esc(it.text)}</span></button>`).join('');
  el.classList.add('show');
  const r = el.getBoundingClientRect();
  el.style.left = Math.max(8, Math.min(x, innerWidth - r.width - 8)) + 'px';
  el.style.top = Math.max(8, Math.min(y, innerHeight - r.height - 8)) + 'px';
  el.onclick = (e) => {
    const b = e.target.closest('[data-i]');
    if (!b) return;
    el.classList.remove('show');
    items[Number(b.dataset.i)].run();
  };
}

// ---------- тема ----------
export function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('theme', t);
  $('meta[name=theme-color]').content = t === 'dark' ? '#1e1f22' : '#e3e5e8';
}

// ---------- вход ----------
export function onboarding(done) {
  open(`
    <div class="logo-big">${LOGO}</div>
    <h2>Добро пожаловать в Xabar</h2>
    <p class="muted">Серверы, каналы, голосовые комнаты и демонстрация экрана — напрямую между устройствами, без регистрации.</p>
    <label>Ваше имя<input id="obName" maxlength="40" placeholder="Например, Отабек" autocomplete="name"></label>
    <label>Ник (по нему вас найдут)<div class="at"><span>@</span><input id="obUser" maxlength="24" placeholder="otabek" autocapitalize="off" spellcheck="false"></div></label>
    <small class="muted">Латиница и цифры, можно «_» между ними. 3–24 знака.</small>
    <button class="btn primary" id="obGo">Начать</button>`, { closable: false });
  const tr = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'j', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'x', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ы: 'i', э: 'e', ю: 'yu', я: 'ya', ў: 'o', қ: 'q', ғ: 'g', ҳ: 'h' };
  let touched = false;
  $('#obUser').addEventListener('input', () => (touched = true));
  $('#obName').addEventListener('input', (e) => {
    if (touched) return;
    const base = [...e.target.value.toLowerCase()].map((c) => tr[c] ?? c).join('').replace(/[^a-z0-9]/g, '').slice(0, 16);
    $('#obUser').value = base ? base + (Math.floor(Math.random() * 900) + 100) : '';
  });
  let busy = false;
  const go = async () => {
    if (busy) return;
    const name = field('obName');
    const u = cleanUser($('#obUser').value);
    if (!name) return toast('Введите имя');
    if (!USER_RE.test(u)) return toast('Ник: латиница и цифры, «_» только между ними, 3–24 знака');
    busy = true;
    hide();
    await done(u, name, Math.floor(Math.random() * 8));
  };
  $('#obGo').onclick = go;
  enterTo('obUser', go);
  focusSoon('obName');
}

// ---------- личные сообщения ----------
export function newDm() {
  const link = `${location.origin}${location.pathname}#add=${state.me.username}`;
  open(`
    <h2>Новая беседа</h2>
    <label>Ник собеседника<div class="at"><span>@</span><input id="ncUser" placeholder="username" autocapitalize="off" spellcheck="false"></div></label>
    <button class="btn primary" id="ncGo">Открыть беседу</button>
    <div class="share-card"><span class="muted">Ваш ник</span><b class="big">@${esc(state.me.username)}</b>
      <button class="btn ghost" id="ncShare">${ic('share')} Поделиться ссылкой</button></div>`);
  const go = () => {
    const u = cleanUser($('#ncUser').value);
    if (!USER_RE.test(u)) return toast('Неверный ник');
    if (u === state.me.username) return toast('Это ваш ник 🙂');
    S.ensureContact(u);
    close();
    ui.openServer(null);
    ui.openView({ type: 'dm', id: u });
  };
  $('#ncGo').onclick = go;
  enterTo('ncUser', go);
  $('#ncShare').onclick = () => share(`Напиши мне в Xabar: @${state.me.username}`, link);
  focusSoon('ncUser');
}

async function share(text, url) {
  try {
    if (navigator.share) return await navigator.share({ title: 'Xabar', text, url });
    await navigator.clipboard.writeText(url);
    toast('Ссылка скопирована');
  } catch {}
}

// ---------- серверы ----------
export function addServer() {
  open(`
    <h2>Свой сервер</h2>
    <p class="muted">Сервер — место для друзей или команды: текстовые каналы и голосовые комнаты.</p>
    <label>Название<input id="gsName" maxlength="40" placeholder="Сервер ${esc(state.me.name)}"></label>
    <button class="btn primary" id="gsCreate">Создать</button>
    <div class="or"><span>или</span></div>
    <label>Ссылка-приглашение<input id="gsLink" placeholder="https://…#join=…" autocapitalize="off" spellcheck="false"></label>
    <button class="btn ghost" id="gsJoin">Войти на сервер</button>`);
  $('#gsCreate').onclick = () => {
    const name = field('gsName') || `Сервер ${state.me.name}`;
    const gid = S.createGroup(name.slice(0, 40));
    close();
    ui.openServer(gid);
    toast('Сервер создан — пригласите друзей');
  };
  const join = () => {
    const m = /join=([a-z0-9]{6,40})\.([a-z0-9_]{3,24})/.exec($('#gsLink').value);
    if (!m) return toast('Это не ссылка-приглашение Xabar');
    if (S.group(m[1]) && S.isMember(m[1], state.me.username)) {
      close();
      return ui.openServer(m[1]);
    }
    S.setInvite(m[1], m[2]);
    close();
    toast('Ждём ответа от участника сервера…');
  };
  $('#gsJoin').onclick = join;
  enterTo('gsLink', join);
  enterTo('gsName', () => $('#gsCreate').click());
  focusSoon('gsName');
}

export function invite(gid) {
  const g = S.group(gid);
  if (!g) return;
  const link = `${location.origin}${location.pathname}#join=${gid}.${state.me.username}`;
  open(`
    <h2>Пригласить на «${esc(g.name)}»</h2>
    <label>Ссылка-приглашение<div class="copy-row"><input id="ivLink" readonly value="${esc(link)}"><button class="btn primary" id="ivCopy">Копировать</button></div></label>
    <small class="muted">Сработает, когда вы или другой участник сервера онлайн.</small>
    <button class="btn ghost" id="ivShare">${ic('share')} Поделиться</button>
    <div class="or"><span>или по нику</span></div>
    <div class="copy-row"><div class="at grow"><span>@</span><input id="ivUser" placeholder="username" autocapitalize="off" spellcheck="false"></div><button class="btn primary" id="ivAdd">Добавить</button></div>`);
  $('#ivCopy').onclick = () => navigator.clipboard?.writeText(link).then(() => toast('Ссылка скопирована'));
  $('#ivShare').onclick = () => share(`Заходи на сервер «${g.name}» в Xabar`, link);
  const add = () => {
    const u = cleanUser($('#ivUser').value);
    if (!USER_RE.test(u) || u === state.me.username) return toast('Неверный ник');
    S.invite(gid, u);
    $('#ivUser').value = '';
    toast(`@${u} добавлен — сервер появится у него, когда он будет онлайн`);
  };
  $('#ivAdd').onclick = add;
  enterTo('ivUser', add);
}

export function newChannel(gid, kind = 'text') {
  open(`
    <h2>Новый канал</h2>
    <div class="kind-pick">
      <label class="kind ${kind === 'text' ? 'sel' : ''}"><input type="radio" name="ck" value="text" ${kind === 'text' ? 'checked' : ''}>${ic('hash')}<span><b>Текстовый</b><small>Сообщения, фото, голосовые</small></span></label>
      <label class="kind ${kind === 'voice' ? 'sel' : ''}"><input type="radio" name="ck" value="voice" ${kind === 'voice' ? 'checked' : ''}>${ic('volume')}<span><b>Голосовой</b><small>Голос, видео и демонстрация экрана</small></span></label>
    </div>
    <label>Название<input id="chName" maxlength="40" placeholder="новый-канал"></label>
    <button class="btn primary" id="chGo">Создать канал</button>`);
  $$('.kind input').forEach((r) => (r.onchange = () => $$('.kind').forEach((k) => k.classList.toggle('sel', k.querySelector('input').checked))));
  const go = () => {
    const k = $('.kind input:checked').value;
    const raw = field('chName') || (k === 'voice' ? 'Голосовой' : 'новый-канал');
    const name = k === 'text' ? raw.toLowerCase().replace(/\s+/g, '-') : raw;
    const id = S.createChannel(gid, name.slice(0, 40), k);
    close();
    if (k === 'text') ui.openView({ type: 'ch', id, gid });
  };
  $('#chGo').onclick = go;
  enterTo('chName', go);
  focusSoon('chName');
}

export function serverMenu(gid, anchor) {
  const g = S.group(gid);
  if (!g) return;
  const r = anchor.getBoundingClientRect();
  menu([
    { icon: 'personAdd', text: 'Пригласить людей', run: () => invite(gid) },
    { icon: 'hash', text: 'Создать текстовый канал', run: () => newChannel(gid, 'text') },
    { icon: 'volume', text: 'Создать голосовой канал', run: () => newChannel(gid, 'voice') },
    { icon: 'pencil', text: 'Переименовать сервер', run: () => renameServer(gid) },
    { icon: 'logout', text: 'Покинуть сервер', danger: true, run: () => {
      if (!confirm(`Покинуть «${g.name}»? Вернуться можно по приглашению.`)) return;
      if (R.current()?.gid === gid) R.leave();
      S.leaveGroup(gid);
      ui.openServer(null);
    } },
  ], r.left + 8, r.bottom + 4);
}

export function channelMenu(id, x, y) {
  const ch = S.channel(id);
  if (!ch) return;
  menu([
    { icon: 'personAdd', text: 'Пригласить', run: () => invite(ch.gid) },
    { icon: 'trash', text: 'Удалить канал', danger: true, run: () => {
      if (!confirm(`Удалить канал «${ch.name}» у всех участников?`)) return;
      if (R.current()?.ch === id) R.leave();
      S.deleteChannel(id);
      if (ui.view?.id === id) ui.view = null;
    } },
  ], x, y);
}

function renameServer(gid) {
  const g = S.group(gid);
  open(`<h2>Переименовать сервер</h2><label>Название<input id="rnName" maxlength="40" value="${esc(g.name)}"></label><button class="btn primary" id="rnGo">Сохранить</button>`);
  const go = () => {
    const name = field('rnName');
    if (!name) return;
    S.renameGroup(gid, name);
    close();
  };
  $('#rnGo').onclick = go;
  enterTo('rnName', go);
  focusSoon('rnName');
}

export function membersModal() {
  open(`<h2>${ic('people', 'h-ic')} Участники</h2><div class="members-modal">${$('#members').innerHTML}</div>`);
  $('.members-modal').onclick = (e) => {
    const u = e.target.closest('[data-user]')?.dataset.user;
    if (u && u !== state.me.username) profile(u);
  };
}

// ---------- профиль и безопасность ----------
export function profile(u) {
  const c = S.contact(u);
  const online = state.net?.isOnline(u);
  open(`
    <div class="profile">${avatar(c.name, c.color, 'xl')}<div><b class="big">${esc(c.name)}</b><div class="muted">@${esc(u)} · ${online ? 'в сети' : 'не в сети'}</div></div></div>
    <div class="row-btns">
      <button class="btn primary" id="pfMsg">${ic('send')} Написать</button>
      <button class="btn ghost" id="pfCall">${ic('phone')} Позвонить</button>
    </div>`);
  $('#pfMsg').onclick = () => {
    close();
    S.ensureContact(u);
    ui.openServer(null);
    ui.openView({ type: 'dm', id: u });
  };
  $('#pfCall').onclick = () => {
    close();
    S.ensureContact(u);
    ui.openServer(null);
    ui.openView({ type: 'dm', id: u });
    R.callDm(u, false);
  };
}

export async function safety(u) {
  const c = S.contact(u);
  if (!c.pub) return toast('Ключ собеседника ещё не получен — он должен хоть раз быть онлайн');
  const code = await fingerprint(state.me.pub, c.pub);
  open(`
    <h2>${ic('shield', 'h-ic')} Код безопасности</h2>
    <div class="safety">${code.split(' ').map((g) => `<b>${g}</b>`).join('')}</div>
    <p class="muted">Сверьте код с @${esc(u)} при встрече или по звонку. Если совпадает — вы общаетесь именно с ним. Если ключ когда-нибудь сменится, Xabar предупредит и остановит отправку.</p>`);
}

// ---------- настройки ----------
export async function settings() {
  const me = state.me;
  const standalone = matchMedia('(display-mode: standalone)').matches;
  // Приложение для Mac (Electron) открывает этот же сайт — внутри него кнопки установки не нужны.
  const desktop = /Electron\//.test(navigator.userAgent);
  const mac = /Mac/.test(navigator.platform || '') && !/iPhone|iPad/.test(navigator.userAgent) && navigator.maxTouchPoints < 2;
  const d = R.devices();
  let list = [];
  try {
    list = await navigator.mediaDevices.enumerateDevices();
  } catch {}
  const opts = (kind, sel) => {
    const items = list.filter((x) => x.kind === kind);
    return `<option value="">По умолчанию</option>` + items.map((x, i) => `<option value="${esc(x.deviceId)}" ${x.deviceId === sel ? 'selected' : ''}>${esc(x.label || `Устройство ${i + 1}`)}</option>`).join('');
  };
  const myCode = me.pub ? (await fingerprint(me.pub, me.pub)).slice(0, 9) : '—';
  open(`
    <h2>Настройки</h2>
    <section class="set">
      <h3>Профиль</h3>
      <div class="profile">${avatar(me.name, me.color, 'xl')}<div><b class="big">${esc(me.name)}</b><div class="muted">@${esc(me.username)}</div></div></div>
      <label>Имя<input id="stName" maxlength="40" value="${esc(me.name)}"></label>
      <div class="colors">${[0, 1, 2, 3, 4, 5, 6, 7].map((i) => `<button data-c="${i}" class="${i === me.color ? 'sel' : ''}" aria-label="Цвет ${i + 1}">${avatar('', i, 'sm')}</button>`).join('')}</div>
    </section>
    <section class="set">
      <h3>Голос и видео</h3>
      <label>Микрофон<select id="stMic">${opts('audioinput', d.mic)}</select></label>
      <div class="meter"><i id="stMeter"></i></div>
      <label>Камера<select id="stCam">${opts('videoinput', d.cam)}</select></label>
      ${'setSinkId' in HTMLMediaElement.prototype ? `<label>Динамики<select id="stOut">${opts('audiooutput', d.out)}</select></label>` : ''}
      <button class="row" id="stNs">${ic('mic')}<span>Шумоподавление</span><i class="switch ${d.ns !== false ? 'on' : ''}"></i></button>
      ${list.some((x) => x.label) ? '' : '<small class="muted">Названия устройств появятся после первого разрешения микрофона.</small>'}
    </section>
    <section class="set">
      <h3>Приложение</h3>
      <div class="rows">
        <button class="row" id="stTheme">${ic('moon')}<span>Тёмная тема</span><i class="switch ${document.documentElement.dataset.theme === 'dark' ? 'on' : ''}"></i></button>
        <button class="row" id="stNotif">${ic('bell')}<span>Уведомления</span><i class="switch ${window.Notification?.permission === 'granted' ? 'on' : ''}"></i></button>
        ${standalone || desktop ? '' : `<button class="row" id="stInstall">${ic('install')}<span>Установить приложение</span></button>`}
        ${mac && !desktop ? `<a class="row" href="${MAC_DMG}" download>${ic('download')}<span>Скачать для Mac (.dmg)<small>Apple Silicon. Первый запуск: Системные настройки → Конфиденциальность и безопасность → «Всё равно открыть»</small></span></a>` : ''}
      </div>
    </section>
    <section class="set">
      <h3>Данные</h3>
      <div class="rows">
        <button class="row" id="stExport">${ic('download')}<span>Скачать базу (.sqlite)</span></button>
        <label class="row">${ic('upload')}<span>Загрузить базу</span><input type="file" id="stImport" accept=".sqlite,.db,application/octet-stream" hidden></label>
        <button class="row danger" id="stWipe">${ic('trash')}<span>Выйти и стереть всё с устройства</span></button>
      </div>
      <p class="muted small">Чаты лежат в SQLite на этом устройстве, сервера с вашими сообщениями нет. В файле базы есть ваш ключ — храните его как пароль. Ключ устройства: ${esc(myCode)}…</p>
    </section>`, { wide: true });

  $('#stName').onchange = (e) => {
    const name = e.target.value.trim();
    if (!name) return;
    S.updateMe(name.slice(0, 40), state.me.color);
    ['user', 'side'].forEach(ui.render);
    toast('Имя сохранено');
  };
  $$('.colors button').forEach((b) => (b.onclick = () => {
    S.updateMe(state.me.name, Number(b.dataset.c));
    ['user', 'side'].forEach(ui.render);
    settings();
  }));
  $('#stMic').onchange = (e) => R.setDevice('mic', e.target.value);
  $('#stCam').onchange = (e) => R.setDevice('cam', e.target.value);
  $('#stOut') && ($('#stOut').onchange = (e) => R.setDevice('out', e.target.value));
  $('#stNs').onclick = () => {
    R.setDevice('ns', R.devices().ns === false);
    $('#stNs .switch').classList.toggle('on', R.devices().ns !== false);
    toast('Применится при следующем входе в звонок');
  };
  $('#stTheme').onclick = () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    $('#stTheme .switch').classList.toggle('on', document.documentElement.dataset.theme === 'dark');
  };
  $('#stNotif').onclick = async () => {
    if (!window.Notification) return toast('Уведомления не поддерживаются');
    const p = await Notification.requestPermission();
    toast(p === 'granted' ? 'Уведомления включены' : 'Разрешите уведомления в настройках браузера');
    $('#stNotif .switch').classList.toggle('on', p === 'granted');
  };
  $('#stInstall') && ($('#stInstall').onclick = install);
  $('#stExport').onclick = () => {
    const blob = new Blob([exportBytes()], { type: 'application/x-sqlite3' });
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `xabar-${me.username}.sqlite` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  };
  $('#stImport').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      state.net?.stop();
      await importBytes(new Uint8Array(await f.arrayBuffer()));
      location.reload();
    } catch (err) {
      toast(err.message || 'Не удалось загрузить базу');
    }
  };
  $('#stWipe').onclick = async () => {
    if (!confirm('Стереть все чаты, серверы и профиль с этого устройства? Отменить нельзя.')) return;
    R.leave();
    state.net?.stop();
    await wipe();
    localStorage.clear();
    location.replace(location.pathname);
  };
  micTest();
}

// Индикатор громкости микрофона в настройках (только если разрешение уже есть).
async function micTest() {
  if (R.current()) return;
  try {
    const perm = await navigator.permissions?.query({ name: 'microphone' });
    if (perm && perm.state !== 'granted') return;
    const d = R.devices();
    const s = await navigator.mediaDevices.getUserMedia({ audio: d.mic ? { deviceId: { ideal: d.mic } } : true });
    const ac = new AudioContext();
    const an = ac.createAnalyser();
    ac.createMediaStreamSource(s).connect(an);
    const buf = new Uint8Array(an.fftSize);
    const tick = () => {
      const el = $('#stMeter');
      if (!el || !$('#modal').classList.contains('show')) {
        s.getTracks().forEach((t) => t.stop());
        ac.close();
        return;
      }
      an.getByteTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += ((v - 128) / 128) ** 2;
      el.style.width = Math.min(100, Math.sqrt(sum / buf.length) * 400) + '%';
      requestAnimationFrame(tick);
    };
    tick();
  } catch {}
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
