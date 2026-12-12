// Левая часть: колонка серверов, список бесед или каналов, панель голосовой связи, панель пользователя.
import * as S from '../store.js';
import * as R from '../rooms.js';
import { $, esc, ic, avatar, GRADS, initials, listTime, dur, LOGO } from '../util.js';
import { ui } from './state.js';
import * as M from './modals.js';

const { state } = S;

export function initNav() {
  $('#rail').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act === 'home') ui.openServer(null);
    else if (b.dataset.act === 'add') M.addServer();
    else if (b.dataset.gid) ui.openServer(b.dataset.gid);
  });
  const side = document.querySelector('.side');
  side.addEventListener('click', (e) => {
    const t = e.target.closest('[data-act],[data-dm],[data-ch]');
    if (!t) return;
    const act = t.dataset.act;
    if (act === 'newdm') return M.newDm();
    if (act === 'srvmenu') return M.serverMenu(ui.server, t);
    if (act === 'newch') return M.newChannel(ui.server, t.dataset.kind);
    if (act === 'mic') return R.toggleMic();
    if (act === 'deaf') return R.toggleDeaf();
    if (act === 'settings') return M.settings();
    if (act === 'leave') return R.leave();
    if (act === 'cam') return R.toggleCam();
    if (act === 'screen') return R.toggleScreen();
    if (act === 'room') return openRoomView();
    if (t.dataset.dm) return ui.openView({ type: 'dm', id: t.dataset.dm });
    if (t.dataset.ch) {
      const ch = S.channel(t.dataset.ch);
      if (ch) ui.openView({ type: ch.kind === 'voice' ? 'voice' : 'ch', id: ch.id, gid: ch.gid });
    }
  });
  side.addEventListener('contextmenu', (e) => {
    const t = e.target.closest('[data-ch]');
    if (!t) return;
    e.preventDefault();
    M.channelMenu(t.dataset.ch, e.clientX, e.clientY);
  });
}

function openRoomView() {
  const r = R.current();
  if (!r) return;
  if (r.kind === 'dm') {
    ui.openServer(null);
    ui.openView({ type: 'dm', id: r.peer });
  } else {
    ui.openServer(r.gid);
    ui.openView({ type: 'voice', id: r.ch, gid: r.gid });
  }
}

const srvIcon = (g) => {
  const [a, b] = GRADS[Math.abs(g.color | 0) % GRADS.length];
  return `<span class="srv" style="background:linear-gradient(135deg,${a},${b})">${esc(initials(g.name))}</span>`;
};

export function renderRail() {
  if (!state.me) return;
  const dmUnread = S.dmList().reduce((a, c) => a + (c.unread || 0), 0);
  const room = R.current();
  const groups = S.groupList();
  $('#rail').innerHTML = `
    <button class="rail-btn home ${ui.server ? '' : 'sel'}" data-act="home" title="Личные сообщения">${LOGO}<i class="pill"></i>${dmUnread ? `<b class="rbadge">${dmUnread > 99 ? '99+' : dmUnread}</b>` : ''}</button>
    <div class="rail-sep"></div>
    ${groups
      .map(
        (g) => `<button class="rail-btn ${ui.server === g.id ? 'sel' : ''} ${g.unread ? 'unread' : ''}" data-gid="${esc(g.id)}" title="${esc(g.name)}">
          ${srvIcon(g)}<i class="pill"></i>${room && room.gid === g.id ? `<span class="rvoice">${ic('volume')}</span>` : ''}${g.unread ? `<b class="rbadge">${g.unread > 99 ? '99+' : g.unread}</b>` : ''}</button>`
      )
      .join('')}
    <button class="rail-btn add" data-act="add" title="Создать сервер или войти по ссылке">${ic('plus')}</button>`;
}

function preview(c) {
  const t = S.typers({ type: 'dm', id: c.username });
  if (t.length) return '<span class="accent">печатает…</span>';
  if (!c.mkind) return state.net?.isOnline(c.username) ? 'В сети' : c.username === state.me.username ? 'Заметки для себя' : '@' + esc(c.username);
  const you = c.mmine ? 'Вы: ' : '';
  if (c.mkind === 'voice') return you + '🎤 Голосовое';
  if (c.mkind === 'image') return you + '🖼 Фото';
  if (c.mkind === 'call') return callText(JSON.parse(c.mmeta || '{}'), c.mmine);
  return esc(you + c.mtext);
}

export function callText(meta, mine) {
  const kind = meta.video ? 'Видеозвонок' : 'Звонок';
  if (meta.st === 'ok') return `${mine ? '↗' : '↙'} ${kind} · ${dur(meta.dur || 0)}`;
  return { missed: `Пропущенный ${kind.toLowerCase()}`, declined: `${kind} отклонён`, noanswer: `${kind}: нет ответа`, busy: `${kind}: занято`, cancelled: `Отменённый ${kind.toLowerCase()}` }[meta.st] || kind;
}

export function renderSide() {
  if (!state.me) return;
  ui.server ? renderServer() : renderDms();
}

function renderDms() {
  $('#sideHead').innerHTML = `<button class="find" data-act="newdm">Найти или начать беседу</button>`;
  const me = state.me.username;
  const room = R.current();
  const rows = S.dmList();
  const self = rows.find((c) => c.username === me);
  const rest = rows.filter((c) => c.username !== me);
  const item = (c) => {
    const isSelf = c.username === me;
    const sel = ui.view?.type === 'dm' && ui.view.id === c.username;
    const online = !isSelf && state.net?.isOnline(c.username);
    const inCall = room && room.kind === 'dm' && room.peer === c.username;
    return `<li class="dm ${sel ? 'sel' : ''} ${c.unread ? 'unread' : ''}" data-dm="${esc(c.username)}">
      <div class="ava-wrap">${isSelf ? `<div class="ava saved">${ic('bookmark')}</div>` : avatar(c.name, c.color)}${isSelf ? '' : `<i class="dot ${online ? 'on' : ''}"></i>`}</div>
      <div class="dm-body"><div class="dm-top"><b>${isSelf ? 'Избранное' : esc(c.name)}</b><time>${c.mts ? listTime(c.mts) : ''}</time></div>
      <small>${c.key_warn ? '<span class="warn">⚠ ключ изменился</span>' : isSelf ? 'Заметки и файлы для себя' : preview(c)}</small></div>
      ${inCall ? `<span class="in-call">${ic('phone')}</span>` : ''}${c.unread ? `<span class="badge">${c.unread}</span>` : ''}</li>`;
  };
  $('#sideBody').innerHTML = `
    <ul class="dm-list">${self ? item(self) : ''}</ul>
    <div class="cat"><span>Личные сообщения</span><button data-act="newdm" title="Новая беседа">${ic('plus')}</button></div>
    <ul class="dm-list">${rest.map(item).join('') || '<li class="hint">Нажмите «+», введите ник друга — и пишите или звоните.</li>'}</ul>`;
}

function renderServer() {
  const g = S.group(ui.server);
  if (!g) return;
  $('#sideHead').innerHTML = `<button class="srv-name" data-act="srvmenu"><b>${esc(g.name)}</b>${ic('chevron')}</button>`;
  const chs = S.channels(g.id);
  const sel = (id) => ui.view && ui.view.id === id;
  const presence = R.roomsOf();
  const room = R.current();
  const text = chs.filter((c) => c.kind === 'text');
  const voice = chs.filter((c) => c.kind === 'voice');
  $('#sideBody').innerHTML = `
    <div class="cat"><span>Текстовые каналы</span><button data-act="newch" data-kind="text" title="Создать канал">${ic('plus')}</button></div>
    <ul class="chan-list">${text
      .map((c) => `<li class="chan ${sel(c.id) ? 'sel' : ''} ${c.unread ? 'unread' : ''}" data-ch="${esc(c.id)}">${ic('hash')}<span>${esc(c.name)}</span>${c.unread ? `<span class="badge">${c.unread}</span>` : ''}</li>`)
      .join('')}</ul>
    <div class="cat"><span>Голосовые каналы</span><button data-act="newch" data-kind="voice" title="Создать голосовой канал">${ic('plus')}</button></div>
    <ul class="chan-list">${voice
      .map((c) => {
        const people = R.participants(R.voiceKey(c.id));
        const here = room && room.key === R.voiceKey(c.id);
        return `<li class="chan voice ${sel(c.id) ? 'sel' : ''} ${here ? 'here' : ''}" data-ch="${esc(c.id)}">${ic('volume')}<span>${esc(c.name)}</span>${people.length ? `<small>${people.length}</small>` : ''}</li>
        ${people.length ? `<ul class="vusers">${people.map((p) => vuser(p)).join('')}</ul>` : ''}`;
      })
      .join('')}</ul>`;
  void presence;
}

function vuser(p) {
  const c = S.contact(p.u);
  return `<li class="vuser ${p.speaking ? 'speaking' : ''}" data-speak="${esc(p.u)}">
    ${avatar(c.name, c.color, 'xs')}<span>${esc(c.name)}</span>
    ${p.screen ? '<b class="live">В ЭФИРЕ</b>' : ''}${p.cam ? ic('video', 'tiny') : ''}${p.deaf ? ic('headsetOff', 'tiny red') : !p.mic ? ic('micOff', 'tiny red') : ''}</li>`;
}

export function renderUser() {
  if (!state.me) return;
  const me = state.me;
  const net = ui.netStatus;
  const sub = { online: '@' + me.username, connecting: 'Подключение…', reconnecting: 'Переподключение…', offline: 'Нет интернета', taken: 'Ник занят на другом устройстве', invalid: 'Недопустимый ник' }[net] || '@' + me.username;
  const muted = R.isMuted();
  const deaf = R.isDeaf();
  $('#userPanel').innerHTML = `
    <button class="me-btn" data-act="settings" title="Настройки профиля">
      <div class="ava-wrap">${avatar(me.name, me.color, 'sm')}<i class="dot ${net === 'online' ? 'on' : net === 'offline' || net === 'taken' ? 'off' : 'idle'}"></i></div>
      <div class="me-txt"><b>${esc(me.name)}</b><small class="${net === 'online' ? '' : 'warn'}">${esc(sub)}</small></div>
    </button>
    <button class="ub ${muted ? 'off' : ''}" data-act="mic" title="${muted ? 'Включить микрофон' : 'Выключить микрофон'} (Ctrl+Shift+M)" aria-pressed="${muted}">${ic(muted ? 'micOff' : 'mic')}</button>
    <button class="ub ${deaf ? 'off' : ''}" data-act="deaf" title="${deaf ? 'Включить звук' : 'Заглушить всё'} (Ctrl+Shift+D)" aria-pressed="${deaf}">${ic(deaf ? 'headsetOff' : 'headset')}</button>
    <button class="ub" data-act="settings" title="Настройки">${ic('gear')}</button>`;
}

export function renderVoice() {
  const el = $('#voicePanel');
  const r = R.current();
  if (!r) {
    el.classList.remove('show');
    el.innerHTML = '';
    return;
  }
  const people = R.participants(r.key);
  const others = people.filter((p) => !p.me);
  const connected = others.some((p) => p.connected);
  const waiting = r.kind === 'dm' && !connected;
  const where = r.kind === 'dm' ? `Звонок · ${esc(S.contact(r.peer).name)}` : `${esc(r.title)} / ${esc(S.group(r.gid)?.name || '')}`;
  const self = R.selfState();
  el.classList.add('show');
  el.innerHTML = `
    <div class="vp-top">
      <button class="vp-info" data-act="room">
        <span class="vp-status ${waiting ? 'wait' : 'ok'}"><span class="bars" id="vpBars"><i></i><i></i><i></i></span>${waiting ? 'Вызов…' : r.kind === 'dm' ? 'Звонок идёт' : 'Голос подключён'}</span>
        <small class="vp-room">${where}</small>
        <small class="vp-stats" id="vpStats"></small>
      </button>
      <button class="ub red" data-act="leave" title="Отключиться">${ic('end')}</button>
    </div>
    <div class="vp-btns">
      <button class="vb ${self.cam ? 'on' : ''}" data-act="cam">${ic(self.cam ? 'video' : 'videoOff')}<span>Камера</span></button>
      <button class="vb ${self.screen ? 'on' : ''}" data-act="screen" ${R.canShare() ? '' : 'disabled title="На телефоне показывать экран нельзя"'}>${ic(self.screen ? 'screenOff' : 'screen')}<span>${self.screen ? 'Стоп' : 'Экран'}</span></button>
    </div>`;
  paintStats();
}

export function paintStats() {
  const s = R.stats();
  const el = $('#vpStats');
  const bars = $('#vpBars');
  if (!el || !bars) return;
  const q = s.rtt == null ? 0 : s.rtt < 120 && s.loss < 0.03 ? 3 : s.rtt < 300 && s.loss < 0.1 ? 2 : 1;
  bars.className = `bars q${q}`;
  el.textContent = s.rtt != null ? `Пинг ${Math.max(1, s.rtt)} мс${s.loss > 0.01 ? ` · потери ${Math.round(s.loss * 100)}%` : ''}${s.relay ? ' · через TURN' : ' · напрямую'}` : '';
}
