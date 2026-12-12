// Голосовые и видеозвонки: WebRTC MediaConnection через PeerJS.
import { $, ic, avatar, dur, uid, toast } from './util.js';
import { pid } from './net.js';
import { ring, stopRing } from './media.js';

const RING_TIMEOUT = 45000;
let ctx = null;
let s = null; // текущий звонок

const media = (video, facing = 'user') =>
  navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: video ? { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
  });

export function initCalls(context) {
  ctx = context;
  const el = $('#call');
  el.innerHTML = `
    <video id="rv" class="rv" autoplay playsinline></video>
    <video id="lv" class="lv" autoplay playsinline muted></video>
    <div class="call-info">
      <div id="cAva"></div>
      <div id="cName" class="c-name"></div>
      <div id="cState" class="c-state"></div>
    </div>
    <div class="call-btns" id="cIncoming">
      <button class="cb red" data-a="decline" aria-label="Отклонить">${ic('end')}<span>Отклонить</span></button>
      <button class="cb green" data-a="accept" aria-label="Принять">${ic('phone')}<span>Принять</span></button>
    </div>
    <div class="call-btns" id="cActive">
      <button class="cb" data-a="mute" aria-label="Микрофон">${ic('mic')}<span>Микрофон</span></button>
      <button class="cb" data-a="cam" aria-label="Камера">${ic('video')}<span>Камера</span></button>
      <button class="cb" data-a="flip" aria-label="Сменить камеру">${ic('flip')}<span>Повернуть</span></button>
      <button class="cb red" data-a="hangup" aria-label="Завершить">${ic('end')}<span>Завершить</span></button>
    </div>`;
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    ({ accept, decline: () => end('declined', true), hangup: () => end('ended', true), mute, cam, flip })[b.dataset.a]();
  });
  ctx.net.addEventListener('call', (e) => incoming(e.detail));
}

export const inCall = () => !!s;

function show(mode) {
  const el = $('#call');
  el.className = `call show ${mode} ${s.video ? 'is-video' : 'is-audio'}`;
  const c = ctx.contact(s.u);
  $('#cAva').innerHTML = avatar(c.name, c.color, 'xl');
  $('#cName').textContent = c.name;
}

const setState = (t) => ($('#cState').textContent = t);

export async function startCall(u, video) {
  if (s) return;
  if (!ctx.net.isOnline(u)) return toast('Контакт не в сети — позвонить можно, когда он онлайн');
  let local;
  try {
    local = await media(video);
  } catch {
    return toast(video ? 'Нет доступа к камере или микрофону' : 'Нет доступа к микрофону');
  }
  const cid = uid();
  const mc = ctx.net.peer.call(pid(u), local, { metadata: { cid, video } });
  s = { u, video, cid, mc, local, out: true, t0: 0, facing: 'user' };
  $('#lv').srcObject = local;
  show('outgoing');
  setState('Вызов…');
  ring('out');
  wire(mc);
  s.timeout = setTimeout(() => end('noanswer', true), RING_TIMEOUT);
}

function incoming(mc) {
  const meta = mc.metadata || {};
  const u = mc.peer.replace(/^xabar-/, '');
  if (s) {
    ctx.net.send(u, { t: 'cx', cid: meta.cid, r: 'busy' });
    setTimeout(() => mc.close(), 300);
    ctx.logCall(u, false, { video: !!meta.video, st: 'missed', dur: 0 });
    return;
  }
  ctx.ensureContact(u);
  s = { u, video: !!meta.video, cid: meta.cid, mc, local: null, out: false, t0: 0, facing: 'user' };
  show('incoming');
  setState(s.video ? 'Входящий видеозвонок' : 'Входящий звонок');
  ring('in');
  ctx.notify(ctx.contact(u).name, s.video ? 'Видеозвонок…' : 'Звонок…', u);
  s.timeout = setTimeout(() => end('missed', false), RING_TIMEOUT);
  wire(mc);
}

async function accept() {
  if (!s || s.out || s.local) return;
  stopRing();
  try {
    s.local = await media(s.video);
  } catch {
    toast('Нет доступа к микрофону/камере');
    return end('declined', true);
  }
  $('#lv').srcObject = s.local;
  s.mc.answer(s.local);
  show('active');
  setState('Соединение…');
}

function wire(mc) {
  mc.on('stream', (remote) => {
    if (!s || s.mc !== mc || s.t0) return;
    clearTimeout(s.timeout);
    stopRing();
    $('#rv').srcObject = remote;
    $('#rv').play().catch(() => {});
    s.t0 = Date.now();
    show('active');
    const tick = () => s && setState(dur((Date.now() - s.t0) / 1000));
    tick();
    s.clock = setInterval(tick, 1000);
  });
  mc.on('close', () => s && s.mc === mc && end(s.t0 ? 'ended' : s.out ? 'declined' : 'missed', false));
  mc.on('error', () => s && s.mc === mc && end('failed', false));
}

export function onSignal(u, d) {
  if (!s || s.u !== u || d.cid !== s.cid) return;
  const map = { decline: s.out ? 'declined' : 'missed', busy: 'busy', end: s.t0 ? 'ended' : s.out ? 'declined' : 'missed' };
  end(map[d.r] || 'ended', false);
}

function end(reason, notify) {
  if (!s) return;
  const c = s;
  s = null;
  clearTimeout(c.timeout);
  clearInterval(c.clock);
  stopRing();
  if (notify) ctx.net.send(c.u, { t: 'cx', cid: c.cid, r: reason === 'declined' ? 'decline' : 'end' });
  try {
    c.mc.close();
  } catch {}
  c.local && c.local.getTracks().forEach((t) => t.stop());
  $('#rv').srcObject = null;
  $('#lv').srcObject = null;
  const seconds = c.t0 ? Math.round((Date.now() - c.t0) / 1000) : 0;
  const st = c.t0 ? 'ok' : reason === 'busy' ? 'busy' : c.out ? (reason === 'noanswer' ? 'noanswer' : 'declined') : 'missed';
  setState({ ok: 'Звонок завершён', busy: 'Занято', declined: 'Отклонён', noanswer: 'Нет ответа', missed: 'Пропущен' }[st]);
  setTimeout(() => !s && ($('#call').className = 'call'), 900);
  ctx.logCall(c.u, c.out, { video: c.video, st, dur: seconds });
}

function mute() {
  const t = s?.local?.getAudioTracks()[0];
  if (!t) return;
  t.enabled = !t.enabled;
  const b = $('#call [data-a=mute]');
  b.classList.toggle('off', !t.enabled);
  b.querySelector('svg').outerHTML = ic(t.enabled ? 'mic' : 'micOff');
}

function cam() {
  const t = s?.local?.getVideoTracks()[0];
  if (!t) return toast('Это голосовой звонок');
  t.enabled = !t.enabled;
  const b = $('#call [data-a=cam]');
  b.classList.toggle('off', !t.enabled);
  b.querySelector('svg').outerHTML = ic(t.enabled ? 'video' : 'videoOff');
}

async function flip() {
  const old = s?.local?.getVideoTracks()[0];
  if (!old) return toast('Это голосовой звонок');
  s.facing = s.facing === 'user' ? 'environment' : 'user';
  try {
    const ns = await navigator.mediaDevices.getUserMedia({ video: { facingMode: s.facing } });
    const nt = ns.getVideoTracks()[0];
    const sender = s.mc.peerConnection?.getSenders().find((x) => x.track && x.track.kind === 'video');
    if (sender) await sender.replaceTrack(nt);
    s.local.removeTrack(old);
    old.stop();
    s.local.addTrack(nt);
    $('#lv').srcObject = s.local;
  } catch {
    toast('Не удалось сменить камеру');
  }
}
