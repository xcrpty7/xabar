// Сцена звонка: плитки участников (камера/аватар), демонстрации экрана, панель управления, входящий звонок.
import * as S from '../store.js';
import * as R from '../rooms.js';
import { $, $$, esc, ic, avatar } from '../util.js';
import { ui } from './state.js';

const { state } = S;
let focus = null; // ключ плитки, развёрнутой крупно

export function initStage() {
  const stage = $('#stage');
  stage.innerHTML = `<div class="tiles" id="tiles"></div><div class="stage-msg" id="stageMsg"></div><div class="stage-bar" id="stageBar"></div>`;
  stage.addEventListener('click', (e) => {
    const b = e.target.closest('[data-sact]');
    if (b) {
      const a = b.dataset.sact;
      if (a === 'mic') R.toggleMic();
      else if (a === 'deaf') R.toggleDeaf();
      else if (a === 'cam') R.toggleCam();
      else if (a === 'flip') R.flipCam();
      else if (a === 'screen') R.toggleScreen();
      else if (a === 'leave') R.leave();
      else if (a === 'join') joinCurrent();
      else if (a === 'full') {
        const t = b.closest('.tile');
        const v = t?.querySelector('video');
        (v?.requestFullscreen ? v : t)?.requestFullscreen?.().catch(() => {});
        if (!document.fullscreenEnabled && v?.webkitEnterFullscreen) v.webkitEnterFullscreen();
      }
      return;
    }
    const t = e.target.closest('.tile');
    if (t) {
      focus = focus === t.dataset.tile ? null : t.dataset.tile;
      renderStage();
    }
  });
  $('#incoming').addEventListener('click', (e) => {
    const a = e.target.closest('[data-iact]')?.dataset.iact;
    if (a === 'decline') R.decline();
    if (a === 'accept') acceptAndOpen(false);
    if (a === 'video') acceptAndOpen(true);
  });
  // Пользователь нажал «Включить звук» (R.resumeAudio): запускаем видео, которым браузер не дал стартовать.
  R.rtc.addEventListener('resume', () => $$('#tiles video').forEach((v) => v.srcObject && v.paused && v.play().catch(() => {})));
}

async function acceptAndOpen(video) {
  const inc = R.incoming();
  if (!inc) return;
  ui.openServer(null);
  ui.openView({ type: 'dm', id: inc.u });
  await R.accept(video);
}

function joinCurrent() {
  const v = ui.view;
  if (v?.type !== 'voice') return;
  const ch = S.channel(v.id);
  if (ch) R.join({ key: R.voiceKey(ch.id), kind: 'voice', gid: ch.gid, ch: ch.id, title: ch.name });
}

function stageRoomKey() {
  const v = ui.view;
  if (!v) return null;
  if (v.type === 'voice') return R.voiceKey(v.id);
  if (v.type === 'dm') {
    const r = R.current();
    return r && r.kind === 'dm' && r.peer === v.id ? r.key : null;
  }
  return null;
}

export function renderStage() {
  const key = stageRoomKey();
  const tiles = $('#tiles');
  if (!key) {
    tiles.innerHTML = '';
    $('#stageBar').innerHTML = '';
    $('#stageMsg').innerHTML = '';
    return;
  }
  const room = R.current();
  const inRoom = room && room.key === key;
  const people = R.participants(key);
  const me = state.me.username;

  // Плитки: сначала демонстрации экрана, потом люди.
  const want = [];
  for (const p of people) if (p.screen && (p.screenStream || p.me)) want.push({ key: p.u + ':screen', p, screen: true });
  for (const p of people) want.push({ key: p.u, p, screen: false });
  if (inRoom && room.kind === 'dm' && !people.some((p) => p.u === room.peer)) {
    want.push({ key: room.peer, p: { u: room.peer, mic: true, cam: false, connected: false, waiting: true }, screen: false });
  }

  const keep = new Set(want.map((w) => w.key));
  $$('.tile', tiles).forEach((t) => !keep.has(t.dataset.tile) && t.remove());
  if (focus && !keep.has(focus)) focus = null;
  tiles.className = `tiles n${Math.min(want.length, 9)} ${focus ? 'has-focus' : ''}`;

  want.forEach((w, i) => {
    let el = tiles.querySelector(`[data-tile="${CSS.escape(w.key)}"]`);
    if (!el) {
      el = document.createElement('div');
      el.className = 'tile';
      el.dataset.tile = w.key;
      el.innerHTML = `<video autoplay playsinline></video><div class="t-ava"></div><div class="t-label"></div><button class="t-full" data-sact="full" title="На весь экран">${ic('fullscreen')}</button>`;
    }
    if (tiles.children[i] !== el) tiles.insertBefore(el, tiles.children[i] || null);
    paintTile(el, w, me);
  });

  const self = R.selfState();
  $('#stageMsg').innerHTML = !inRoom
    ? `<div class="join-card"><b>${people.length ? `В канале: ${people.length}` : 'В канале пока никого'}</b><button class="btn primary" data-sact="join">${ic('volume')} Присоединиться</button></div>`
    : room.kind === 'dm' && !people.some((p) => !p.me && p.connected)
      ? `<div class="calling">Вызов…</div>`
      : '';
  $('#stageBar').innerHTML = inRoom
    ? `<button class="sb ${self.cam ? 'on' : ''}" data-sact="cam" title="Камера">${ic(self.cam ? 'video' : 'videoOff')}</button>
       ${self.cam ? `<button class="sb mobile-only" data-sact="flip" title="Сменить камеру">${ic('flip')}</button>` : ''}
       <button class="sb ${self.screen ? 'on' : ''}" data-sact="screen" title="Демонстрация экрана" ${R.canShare() ? '' : 'disabled'}>${ic(self.screen ? 'screenOff' : 'screen')}</button>
       <button class="sb ${self.mic ? '' : 'off'}" data-sact="mic" title="Микрофон">${ic(self.mic ? 'mic' : 'micOff')}</button>
       <button class="sb ${self.deaf ? 'off' : ''}" data-sact="deaf" title="Звук">${ic(self.deaf ? 'headsetOff' : 'headset')}</button>
       <button class="sb red" data-sact="leave" title="Отключиться">${ic('end')}</button>`
    : '';
  paintSpeaking();
}

function paintTile(el, w, me) {
  const p = w.p;
  const c = S.contact(p.u);
  const name = p.u === me ? state.me.name : c.name;
  const color = p.u === me ? state.me.color : c.color;
  const video = el.querySelector('video');
  let stream = null;
  let hasVideo = false;
  if (w.screen) {
    stream = p.screenStream;
    hasVideo = !!stream;
  } else if (p.cam && p.stream && p.stream.getVideoTracks().length) {
    stream = p.stream;
    hasVideo = true;
  }
  // Звук людей играет отдельный <audio>; у чужой демонстрации свой звук (вкладка/система).
  // muted ставим до play(): от него зависит, разрешит ли браузер автозапуск.
  video.muted = !w.screen || p.u === me || R.isDeaf();
  if (video.srcObject !== stream) {
    video.srcObject = stream;
    // Со звуком без нажатия браузер может не запустить — просим кнопку «Включить звук» (её показывает app.js).
    if (stream) video.play().catch((e) => e?.name === 'NotAllowedError' && !video.muted && R.rtc.dispatchEvent(new CustomEvent('autoplay')));
  }
  el.classList.toggle('has-video', hasVideo);
  el.classList.toggle('screen', w.screen);
  el.classList.toggle('mirror', !w.screen && p.u === me);
  el.classList.toggle('focus', focus === w.key);
  el.classList.toggle('waiting', !!p.waiting || (!p.me && !p.connected));
  el.dataset.speak = w.screen ? '' : p.u;
  el.querySelector('.t-ava').innerHTML = hasVideo ? '' : avatar(name, color, 'xl');
  const quality = !p.me && p.rtt != null ? `<span class="t-rtt ${p.rtt > 250 ? 'bad' : ''}">${Math.max(1, p.rtt)} мс</span>` : '';
  el.querySelector('.t-label').innerHTML = w.screen
    ? `${ic('screen', 'tiny')}<span>${esc(name)} — экран</span>`
    : `${p.deaf ? ic('headsetOff', 'tiny red') : !p.mic ? ic('micOff', 'tiny red') : ''}<span>${esc(name)}${p.u === me ? ' (вы)' : ''}</span>${p.waiting ? '<span class="t-rtt">вызов…</span>' : !p.me && !p.connected ? '<span class="t-rtt">соединение…</span>' : quality}`;
}

export function paintSpeaking() {
  const r = R.current();
  const speaking = new Set(r ? R.participants(r.key).filter((p) => p.speaking).map((p) => p.u) : []);
  $$('[data-speak]').forEach((el) => el.classList.toggle('speaking', !!el.dataset.speak && speaking.has(el.dataset.speak)));
}

export function renderIncoming() {
  const inc = R.incoming();
  const el = $('#incoming');
  if (!inc) {
    el.classList.remove('show');
    el.innerHTML = '';
    return;
  }
  const c = S.contact(inc.u);
  el.innerHTML = `<div class="inc-card">
    <div class="inc-ava">${avatar(c.name, c.color, 'xl')}</div>
    <b>${esc(c.name)}</b><small>${inc.video ? 'Входящий видеозвонок…' : 'Входящий звонок…'}</small>
    <div class="inc-btns">
      <button class="cb red" data-iact="decline" title="Отклонить">${ic('end')}</button>
      <button class="cb green" data-iact="accept" title="Принять">${ic('phone')}</button>
      ${inc.video ? `<button class="cb green" data-iact="video" title="Принять с видео">${ic('video')}</button>` : ''}
    </div></div>`;
  el.classList.add('show');
}
