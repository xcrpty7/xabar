// Голосовые комнаты (как в Discord): личный звонок = комната на двоих, голосовой канал = комната до 8 человек.
// Сетка (mesh): каждый соединяется с каждым; инициатор — меньший ник, поэтому встречных вызовов не бывает.
// Демонстрация экрана — отдельный поток (PeerJS не умеет пересогласование), камера — через replaceTrack.
import { ring, stopRing, tone } from './media.js';

export const rtc = new EventTarget();
const emit = (type, detail) => rtc.dispatchEvent(new CustomEvent(type, { detail }));

export const MAX_ROOM = 8;
const RING_MS = 45000;
const RETRY_MS = 7000;
const OFFER_WAIT = 15000; // вызов без ответа столько — закрываем и звоним заново
let ctx = null; // { net, me(), targets(room) -> [u], allowed(u, room) -> bool, logCall(u, out, meta), name(u), notify, toast }

const st = {
  room: null, // { key, kind: 'dm'|'voice', peer?, gid?, ch?, title }
  local: null,
  micTrack: null,
  camTrack: null,
  blankTrack: null,
  mic: true,
  cam: false,
  deaf: false,
  screen: null,
  peers: new Map(), // u -> peer
  presence: new Map(), // roomKey -> Map(u -> state)
  incoming: null,
  outgoing: null,
  joinedAt: 0,
  connectedOnce: false,
  speaking: new Set(),
  stats: { rtt: null, loss: 0, relay: false },
};

export const dmKey = (a, b) => 'dm:' + [a, b].sort().join('+');
export const voiceKey = (ch) => 'v:' + ch;
const ROOM_RE = /^(dm:[a-z0-9_]{3,24}\+[a-z0-9_]{3,24}|v:[a-z0-9]{6,40})$/;

// ---------- устройства ----------
const dev = () => {
  try {
    return JSON.parse(localStorage.getItem('xabar-dev') || '{}');
  } catch {
    return {};
  }
};
export const devices = dev;
export function setDevice(kind, id) {
  localStorage.setItem('xabar-dev', JSON.stringify({ ...dev(), [kind]: id }));
  if (kind === 'out') for (const p of st.peers.values()) applySink(p.audio);
}
const audioC = () => ({
  echoCancellation: true, noiseSuppression: dev().ns !== false, autoGainControl: true, channelCount: 1,
  ...(dev().mic ? { deviceId: { ideal: dev().mic } } : {}),
});
const VIDEO = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
const videoC = (facing) => ({
  ...VIDEO,
  ...(facing ? { facingMode: facing } : dev().cam ? { deviceId: { ideal: dev().cam } } : { facingMode: 'user' }),
});
function applySink(el) {
  const out = dev().out;
  if (el && out && el.setSinkId) el.setSinkId(out).catch(() => {});
}

// ---------- SDP и битрейт ----------
function opusTune(sdp) {
  const m = /a=rtpmap:(\d+) opus\/48000\/2/i.exec(sdp);
  if (!m) return sdp;
  return sdp.replace(new RegExp(`a=fmtp:${m[1]} ([^\\r\\n]*)`), (_, params) => {
    const kv = new Map(params.split(';').filter(Boolean).map((s) => s.trim().split('=')));
    kv.set('useinbandfec', '1'); // восстановление потерянных пакетов
    kv.set('maxaveragebitrate', '64000');
    kv.set('stereo', '0');
    return `a=fmtp:${m[1]} ` + [...kv].map(([k, v]) => `${k}=${v}`).join(';');
  });
}

async function tune(pc, kind) {
  if (!pc) return;
  const n = Math.max(1, st.peers.size);
  for (const s of pc.getSenders()) {
    if (!s.track) continue;
    const p = s.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    if (s.track.kind === 'audio') {
      p.encodings[0].maxBitrate = 64000;
      p.encodings[0].priority = 'high';
      p.encodings[0].networkPriority = 'high';
    } else if (kind === 'screen') {
      p.encodings[0].maxBitrate = n > 3 ? 1500000 : 2500000;
      p.degradationPreference = 'maintain-resolution';
    } else {
      p.encodings[0].maxBitrate = n > 3 ? 450000 : n > 1 ? 700000 : 1200000;
      p.degradationPreference = 'balanced';
    }
    await s.setParameters(p).catch(() => {});
  }
}

// ---------- локальные дорожки ----------
function blankVideo() {
  if (st.blankTrack && st.blankTrack.readyState === 'live') return st.blankTrack;
  const c = Object.assign(document.createElement('canvas'), { width: 16, height: 9 });
  c.getContext('2d').fillRect(0, 0, 16, 9);
  const s = c.captureStream(1);
  st.blankTrack = s.getVideoTracks()[0];
  return st.blankTrack;
}

function silentAudio() {
  return audioCtx().createMediaStreamDestination().stream.getAudioTracks()[0];
}

async function buildLocal(cam) {
  let micTrack;
  try {
    micTrack = (await navigator.mediaDevices.getUserMedia({ audio: audioC() })).getAudioTracks()[0];
  } catch {
    ctx.toast('Нет доступа к микрофону — вы в комнате без звука');
    micTrack = silentAudio();
    st.mic = false;
  }
  let video = blankVideo();
  if (cam) {
    try {
      st.camTrack = (await navigator.mediaDevices.getUserMedia({ video: videoC() })).getVideoTracks()[0];
      video = st.camTrack;
      st.cam = true;
    } catch {
      ctx.toast('Нет доступа к камере');
    }
  }
  micTrack.enabled = st.mic && !st.deaf;
  st.micTrack = micTrack;
  st.local = new MediaStream([micTrack, video]);
  watchLevel(ctx.me(), st.local);
}

// ---------- вход и выход ----------
export async function join(room, { cam = false } = {}) {
  if (st.joining) return false;
  if (st.room && st.room.key === room.key) return true;
  const people = st.presence.get(room.key);
  if (people && people.size >= MAX_ROOM) {
    ctx.toast(`В комнате уже ${MAX_ROOM} человек — это предел для звонка без сервера`);
    return false;
  }
  st.joining = true;
  try {
    if (st.room) leave('switch');
    st.mic = st.mic !== false;
    st.cam = false;
    st.room = room;
    st.joinedAt = Date.now();
    st.connectedOnce = false;
    emit('update');
    await buildLocal(cam);
    if (st.room !== room) return stopLocal(), false; // успели выйти, пока ждали разрешения
    setPresence(ctx.me(), room.key, selfState());
    broadcast();
    tone([523, 784], 0.12, 0.05);
    ensure();
    emit('update');
    return true;
  } finally {
    st.joining = false;
  }
}

export function leave(reason = 'leave') {
  const room = st.room;
  if (!room) return;
  st.room = null;
  stopScreen(true);
  for (const [u, p] of st.peers) closePeer(u, p);
  st.peers.clear();
  stopLocal();
  st.presence.get(room.key)?.delete(ctx.me());
  for (const u of ctx.targets(room)) ctx.net.send(u, { t: 'vs', room: room.key, in: false });
  if (st.outgoing && st.outgoing.room === room.key) {
    ctx.net.send(st.outgoing.u, { t: 'ringx', room: room.key, r: 'cancel' });
    clearTimeout(st.outgoing.timer);
  }
  if (room.kind === 'dm') {
    const out = !!st.outgoing || room.out;
    const dur = st.connectedOnce ? Math.round((Date.now() - st.connectedAt) / 1000) : 0;
    const st2 = st.connectedOnce ? 'ok' : reason === 'declined' ? 'declined' : reason === 'busy' ? 'busy' : out ? (reason === 'noanswer' ? 'noanswer' : 'cancelled') : 'missed';
    ctx.logCall(room.peer, out, { video: !!room.video, st: st2, dur });
  }
  st.outgoing = null;
  stopRing();
  st.speaking.clear();
  if (reason !== 'switch') tone([784, 523], 0.12, 0.05);
  emit('update');
}

function stopLocal() {
  for (const t of [st.micTrack, st.camTrack]) t && t.stop();
  st.micTrack = st.camTrack = st.local = null;
  st.cam = false;
  unwatch(ctx.me());
}

export const current = () => st.room;
export const localStream = () => st.local;
export const screenStream = () => st.screen;
export const stats = () => st.stats;
export const selfState = () => ({ mic: st.mic, cam: st.cam, deaf: st.deaf, screen: !!st.screen });

export function participants(key) {
  const map = st.presence.get(key);
  if (!map) return [];
  return [...map].map(([u, s]) => {
    const p = st.peers.get(u);
    return {
      u, ...s, me: u === ctx.me(), speaking: st.speaking.has(u),
      connected: u === ctx.me() || !!p?.stream, rtt: p?.rtt ?? null,
      stream: u === ctx.me() ? st.local : p?.stream || null,
      screenStream: u === ctx.me() ? st.screen : p?.screen || null,
    };
  });
}

export const roomsOf = () => st.presence;

// ---------- присутствие ----------
function setPresence(u, key, s) {
  if (!st.presence.has(key)) st.presence.set(key, new Map());
  st.presence.get(key).set(u, { mic: !!s.mic, cam: !!s.cam, deaf: !!s.deaf, screen: !!s.screen });
}

function dropPresence(u) {
  let changed = false;
  for (const [key, map] of st.presence) {
    if (map.delete(u)) changed = true;
    if (!map.size) st.presence.delete(key);
  }
  return changed;
}

function broadcast() {
  if (!st.room) return;
  setPresence(ctx.me(), st.room.key, selfState());
  const msg = { t: 'vs', room: st.room.key, in: true, ...selfState(), gid: st.room.gid || null };
  for (const u of ctx.targets(st.room)) ctx.net.isOnline(u) && ctx.net.send(u, msg);
}

// Новому собеседнику в сети сообщаем, где мы.
export function onPeerOnline(u) {
  if (st.room && ctx.targets(st.room).includes(u)) {
    ctx.net.send(u, { t: 'vs', room: st.room.key, in: true, ...selfState(), gid: st.room.gid || null });
  }
}

export function onPeerOffline(u) {
  const p = st.peers.get(u);
  if (p) {
    closePeer(u, p);
    st.peers.delete(u);
  }
  if (dropPresence(u)) emit('update');
  if (st.incoming && st.incoming.u === u) endIncoming('missed');
  checkAlone();
}

export function onSignal(u, d) {
  if (typeof d.room !== 'string' || !ROOM_RE.test(d.room) || !ctx.allowed(u, d.room)) return;
  if (d.t === 'vs') {
    dropPresence(u);
    if (d.in) setPresence(u, d.room, d);
    if (st.room && st.room.key === d.room) {
      if (d.in && !st.peers.has(u)) tone([660], 0.08, 0.04);
      if (!d.in) {
        const p = st.peers.get(u);
        if (p) closePeer(u, p), st.peers.delete(u);
      } else {
        const p = st.peers.get(u);
        if (p && !d.screen && p.screenIn) closeQuiet(p.screenIn), (p.screenIn = null), (p.screen = null);
      }
      ensure();
    }
    emit('update');
    checkAlone();
    return;
  }
  if (d.t === 'ring') return onRing(u, d);
  if (d.t === 'ringx') {
    if (st.incoming && st.incoming.room === d.room) return endIncoming(d.r === 'cancel' ? 'missed' : 'missed');
    if (st.room && st.room.key === d.room && !st.connectedOnce) return leave(d.r === 'busy' ? 'busy' : 'declined');
  }
}

function checkAlone() {
  // Личный звонок заканчивается, когда собеседник вышел.
  if (!st.room || st.room.kind !== 'dm' || !st.connectedOnce) return;
  const others = [...(st.presence.get(st.room.key)?.keys() || [])].filter((u) => u !== ctx.me());
  if (!others.length) leave('ended');
}

// ---------- сетка соединений ----------
function peer(u) {
  if (!st.peers.has(u)) st.peers.set(u, { av: null, avTry: 0, stream: null, audio: null, screenIn: null, screenOut: null, screenTry: 0, screen: null, rtt: null, lost: 0, recv: 0, discAt: 0 });
  return st.peers.get(u);
}

function ensure() {
  if (!st.room || !st.local) return;
  const me = ctx.me();
  const here = [...(st.presence.get(st.room.key)?.keys() || [])].filter((u) => u !== me && ctx.net.isOnline(u));
  for (const u of here) {
    const p = peer(u);
    // Оффер потерялся или собеседник отклонил вызов: у неоткрытого соединения PeerJS не шлёт close — обнуляем сами.
    // Обработчики старого вызова сверяют p.av / p.screenOut со своим mc и новый не трогают.
    if (p.av && !p.stream && me < u && Date.now() - p.avTry > OFFER_WAIT) {
      const o = p.av;
      p.av = null;
      closeQuiet(o);
    }
    if (!p.av && me < u && Date.now() - p.avTry > RETRY_MS) {
      p.avTry = Date.now();
      const mc = ctx.net.call(u, st.local, { room: st.room.key, kind: 'av' }, opusTune);
      if (mc) wireAv(u, p, mc);
    }
    if (p.screenOut && !p.screenOut.open && Date.now() - p.screenTry > OFFER_WAIT) {
      const o = p.screenOut;
      p.screenOut = null;
      closeQuiet(o);
    }
    if (st.screen && !p.screenOut) {
      p.screenTry = Date.now();
      const mc = ctx.net.call(u, st.screen, { room: st.room.key, kind: 'screen' });
      if (mc) {
        p.screenOut = mc;
        mc.on('close', () => p.screenOut === mc && (p.screenOut = null));
        mc.on('error', () => p.screenOut === mc && (p.screenOut = null));
        mc.on('stream', () => tune(mc.peerConnection, 'screen'));
        setTimeout(() => tune(mc.peerConnection, 'screen'), 1500);
      }
    }
  }
  for (const [u, p] of st.peers) {
    if (!here.includes(u)) {
      closePeer(u, p);
      st.peers.delete(u);
    }
  }
}

export function onCall(u, mc) {
  const meta = mc.metadata || {};
  if (!st.room || meta.room !== st.room.key || !st.local) return setTimeout(() => mc.close(), 0);
  const p = peer(u);
  if (meta.kind === 'screen') {
    if (p.screenIn) closeQuiet(p.screenIn);
    p.screenIn = mc;
    mc.answer();
    mc.on('stream', (s) => {
      p.screen = s;
      emit('update');
    });
    const gone = () => {
      if (p.screenIn !== mc) return;
      p.screenIn = null;
      p.screen = null;
      emit('update');
    };
    mc.on('close', gone);
    mc.on('error', gone);
    return;
  }
  if (p.av && p.av !== mc) closeQuiet(p.av);
  mc.answer(st.local, { sdpTransform: opusTune });
  wireAv(u, p, mc);
}

function wireAv(u, p, mc) {
  p.av = mc;
  mc.on('stream', (s) => {
    if (p.av !== mc) return;
    p.stream = s;
    p.discAt = 0;
    if (!p.audio) {
      p.audio = new Audio();
      p.audio.autoplay = true;
      p.audio.setAttribute('playsinline', '');
      document.body.appendChild(p.audio);
      p.audio.hidden = true;
    }
    p.audio.srcObject = s;
    p.audio.muted = st.deaf;
    applySink(p.audio);
    p.audio.play().catch((e) => e?.name === 'NotAllowedError' && emit('autoplay')); // AbortError при смене потока — не повод
    watchLevel(u, s);
    tune(mc.peerConnection, 'av');
    if (!st.connectedOnce) {
      st.connectedOnce = true;
      st.connectedAt = Date.now();
      stopRing();
      if (st.outgoing) clearTimeout(st.outgoing.timer), (st.outgoing = null);
    }
    emit('update');
  });
  mc.on('iceStateChanged', (s) => {
    if (p.av !== mc) return;
    if (s === 'disconnected') {
      p.discAt = Date.now();
      emit('update');
      // Если за 6 с не восстановилось — пересоздаём соединение.
      setTimeout(() => p.av === mc && p.discAt && Date.now() - p.discAt >= 5900 && mc.close(), 6000);
    } else if (s === 'connected' || s === 'completed') {
      p.discAt = 0;
      emit('update');
    }
  });
  const gone = () => {
    if (p.av !== mc) return;
    p.av = null;
    p.stream = null;
    p.avTry = 0;
    unwatch(u);
    if (p.audio) p.audio.srcObject = null;
    emit('update');
    setTimeout(ensure, 800);
  };
  mc.on('close', gone);
  mc.on('error', gone);
}

function closeQuiet(mc) {
  try {
    mc.close();
  } catch {}
}

function closePeer(u, p) {
  for (const mc of [p.av, p.screenIn, p.screenOut]) mc && closeQuiet(mc);
  p.av = p.screenIn = p.screenOut = null;
  if (p.audio) {
    p.audio.srcObject = null;
    p.audio.remove();
    p.audio = null;
  }
  unwatch(u);
  st.speaking.delete(u);
}

// ---------- управление ----------
export function toggleMic() {
  if (!st.room) {
    st.mic = !st.mic;
    return emit('update');
  }
  if (st.deaf) return toggleDeaf();
  st.mic = !st.mic;
  if (st.micTrack) st.micTrack.enabled = st.mic;
  tone(st.mic ? [700] : [440], 0.07, 0.04);
  broadcast();
  emit('update');
}

export function toggleDeaf() {
  st.deaf = !st.deaf;
  for (const p of st.peers.values()) if (p.audio) p.audio.muted = st.deaf;
  if (st.micTrack) st.micTrack.enabled = st.mic && !st.deaf;
  tone(st.deaf ? [440, 330] : [500, 700], 0.07, 0.04);
  broadcast();
  emit('update');
}

async function replaceVideo(track) {
  for (const p of st.peers.values()) {
    const s = p.av?.peerConnection?.getSenders().find((x) => x.track && x.track.kind === 'video');
    if (s) await s.replaceTrack(track).catch(() => {});
  }
  const old = st.local.getVideoTracks()[0];
  if (old) st.local.removeTrack(old);
  st.local.addTrack(track);
}

const getCam = async (c) => (await navigator.mediaDevices.getUserMedia({ video: c })).getVideoTracks()[0];

// true — открыта именно запрошенная камера.
export async function toggleCam(face) {
  if (!st.room || !st.local || st.camBusy) return false; // двойное нажатие не открывает две камеры
  st.camBusy = true;
  try {
    return await switchCam(face);
  } finally {
    st.camBusy = false;
  }
}

async function switchCam(face) {
  const local = st.local;
  const old = st.camTrack;
  if (st.cam && !face) {
    st.camTrack = null;
    st.cam = false;
    await replaceVideo(blankVideo());
    old && old.stop();
    broadcast();
    emit('update');
    return true;
  }
  // На части Android две камеры сразу не открываются (NotReadableError): сначала отпускаем старую.
  const back = old?.getSettings?.().deviceId;
  old && old.stop();
  let t = await getCam(videoC(face)).catch(() => null);
  const ok = !!t;
  if (!t && old) t = await getCam(back ? { ...VIDEO, deviceId: { exact: back } } : videoC(facing)).catch(() => null);
  if (st.local !== local) return t && t.stop(), false; // вышли из комнаты, пока ждали камеру
  if (t) {
    st.camTrack = t;
    st.cam = true;
    facing = t.getSettings?.().facingMode || (ok && face) || facing;
    await replaceVideo(t);
  } else if (old) {
    st.camTrack = null; // старая уже остановлена — не оставляем мёртвую дорожку
    st.cam = false;
    await replaceVideo(blankVideo());
  }
  if (!ok) ctx.toast(t ? 'Не удалось переключить камеру' : 'Нет доступа к камере');
  if (t || old) {
    broadcast();
    emit('update');
  }
  return ok;
}

let facing = 'user';
export function flipCam() {
  return toggleCam(facing === 'user' ? 'environment' : 'user');
}

export const canShare = () => !!navigator.mediaDevices?.getDisplayMedia;

export async function toggleScreen() {
  if (!st.room) return;
  if (st.screen) return stopScreen();
  if (!canShare()) return ctx.toast('Этот браузер не умеет показывать экран (на телефоне — только смотреть)');
  let s;
  try {
    // Системный звук (Mac-приложение, Windows) включал бы и голоса собеседников, которые играет наша же
    // страница, — у них было бы эхо. restrictOwnAudio убирает звук нашей страницы; не умеет — системный не берём.
    const own = !!navigator.mediaDevices.getSupportedConstraints?.().restrictOwnAudio;
    s = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 60 }, width: { max: 1920 }, height: { max: 1080 } },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, ...(own ? { restrictOwnAudio: true } : {}) },
      selfBrowserSurface: 'exclude', surfaceSwitching: 'include', systemAudio: own ? 'include' : 'exclude',
    });
  } catch {
    return;
  }
  if (!st.room) return s.getTracks().forEach((t) => t.stop());
  const v = s.getVideoTracks()[0];
  if (v) {
    v.contentHint = 'detail'; // чёткий текст важнее плавности
    v.addEventListener('ended', () => stopScreen());
  }
  st.screen = s;
  broadcast();
  ensure();
  emit('update');
}

function stopScreen(silent) {
  if (!st.screen) return;
  st.screen.getTracks().forEach((t) => t.stop());
  st.screen = null;
  for (const p of st.peers.values()) {
    if (p.screenOut) closeQuiet(p.screenOut);
    p.screenOut = null;
  }
  if (!silent) {
    broadcast();
    emit('update');
  }
}

export const isMuted = () => !st.mic;
export const isDeaf = () => st.deaf;

// ---------- личные звонки ----------
export async function callDm(u, video) {
  if (st.room && st.room.kind === 'dm' && st.room.peer === u) return;
  // Он уже звонит нам: перезвон = ответ. Иначе карточка висит, а через 45 с в журнале ложный «пропущенный».
  if (st.incoming && st.incoming.u === u) return accept(video);
  if (!ctx.net.ready) return ctx.toast('Нет связи с сетью — подождите пару секунд');
  if (!ctx.net.isOnline(u)) return ctx.toast('Собеседник не в сети — позвонить можно, когда он онлайн');
  const key = dmKey(ctx.me(), u);
  const ok = await join({ key, kind: 'dm', peer: u, video, out: true, title: ctx.name(u) }, { cam: video });
  if (!ok || !st.room || st.room.key !== key) return;
  st.outgoing = { u, room: key, timer: setTimeout(() => st.room?.key === key && !st.connectedOnce && leave('noanswer'), RING_MS) };
  if (!st.connectedOnce) ring('out');
  ctx.net.send(u, { t: 'ring', room: key, video: !!video });
  emit('update');
}

function onRing(u, d) {
  if (d.room !== dmKey(ctx.me(), u)) return;
  if (st.room && st.room.key === d.room) return; // оба позвонили одновременно — уже в комнате
  if (st.incoming) {
    if (st.incoming.u !== u) ctx.net.send(u, { t: 'ringx', room: d.room, r: 'busy' });
    return;
  }
  st.incoming = { u, room: d.room, video: !!d.video, timer: setTimeout(() => endIncoming('missed'), RING_MS) };
  ring('in');
  ctx.notify(ctx.name(u), d.video ? 'Видеозвонок…' : 'Звонок…', { dm: u });
  emit('incoming', st.incoming);
}

export const incoming = () => st.incoming;

export async function accept(withVideo) {
  const inc = st.incoming;
  if (!inc || inc.accepting) return;
  inc.accepting = true;
  clearTimeout(inc.timer);
  stopRing();
  st.incoming = null;
  emit('incoming', null);
  await join({ key: inc.room, kind: 'dm', peer: inc.u, video: inc.video, out: false, title: ctx.name(inc.u) }, { cam: withVideo ?? inc.video });
}

export function decline() {
  const inc = st.incoming;
  if (!inc) return;
  ctx.net.send(inc.u, { t: 'ringx', room: inc.room, r: 'decline' });
  endIncoming('declined');
}

function endIncoming(stt) {
  const inc = st.incoming;
  if (!inc) return;
  clearTimeout(inc.timer);
  st.incoming = null;
  stopRing();
  ctx.logCall(inc.u, false, { video: inc.video, st: stt === 'declined' ? 'declined' : 'missed', dur: 0 });
  emit('incoming', null);
}

// ---------- звук ----------
// Один AudioContext на всё (индикатор речи, тихий микрофон): браузеры ограничивают их число.
let ac = null;
function audioCtx() {
  ac = ac || new (window.AudioContext || window.webkitAudioContext)();
  if (ac.state === 'suspended') ac.resume().catch(() => {});
  return ac;
}

// Браузер не дал автозапуск звука (событие 'autoplay'): вызывать из обработчика нажатия.
export function resumeAudio() {
  for (const p of st.peers.values()) if (p.audio && p.audio.srcObject) p.audio.play().catch((e) => e?.name === 'NotAllowedError' && emit('autoplay'));
  if (ac && ac.state === 'suspended') ac.resume().catch(() => {});
  emit('resume'); // сцена перезапускает свои <video> (у демонстрации экрана свой звук)
}

// ---------- индикатор речи ----------
const meters = new Map(); // u -> { an, buf, src, hold }
function watchLevel(u, stream) {
  unwatch(u);
  try {
    const a = audioCtx();
    if (!stream.getAudioTracks().length) return;
    const src = a.createMediaStreamSource(stream);
    const an = a.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    meters.set(u, { an, src, buf: new Uint8Array(an.fftSize), hold: 0 });
  } catch (e) {
    console.warn('meter', e);
  }
}
function unwatch(u) {
  const m = meters.get(u);
  if (!m) return;
  try {
    m.src.disconnect();
  } catch {}
  meters.delete(u);
}
setInterval(() => {
  if (!st.room) return;
  let changed = false;
  const now = Date.now();
  for (const [u, m] of meters) {
    m.an.getByteTimeDomainData(m.buf);
    let sum = 0;
    for (const v of m.buf) sum += ((v - 128) / 128) ** 2;
    const rms = Math.sqrt(sum / m.buf.length);
    const muted = u === ctx.me() ? !st.mic || st.deaf : st.presence.get(st.room.key)?.get(u)?.mic === false;
    if (rms > 0.025 && !muted) m.hold = now + 350;
    const on = m.hold > now;
    if (on !== st.speaking.has(u)) {
      on ? st.speaking.add(u) : st.speaking.delete(u);
      changed = true;
    }
  }
  if (changed) emit('speaking');
}, 90);

// ---------- качество связи ----------
setInterval(async () => {
  if (!st.room) return;
  let rtts = [];
  let lossSum = 0;
  let relay = false;
  for (const p of st.peers.values()) {
    const pc = p.av?.peerConnection;
    if (!pc) continue;
    try {
      const rep = await pc.getStats();
      let pair = null;
      let lost = 0;
      let recv = 0;
      rep.forEach((r) => {
        if (r.type === 'transport' && r.selectedCandidatePairId) pair = rep.get(r.selectedCandidatePairId);
        if (!pair && r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r;
        if (r.type === 'inbound-rtp' && r.kind === 'audio') {
          lost += r.packetsLost || 0;
          recv += r.packetsReceived || 0;
        }
      });
      if (pair && pair.currentRoundTripTime != null) {
        p.rtt = Math.round(pair.currentRoundTripTime * 1000);
        rtts.push(p.rtt);
        const lc = rep.get(pair.localCandidateId);
        if (lc && lc.candidateType === 'relay') relay = true;
      }
      const dl = lost - p.lost;
      const dr = recv - p.recv;
      p.lost = lost;
      p.recv = recv;
      if (dl + dr > 0) lossSum = Math.max(lossSum, dl / (dl + dr));
    } catch {}
  }
  st.stats = { rtt: rtts.length ? Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length) : null, loss: lossSum, relay };
  emit('stats', st.stats);
}, 2000);

setInterval(() => st.room && ensure(), 2500);

export function initRooms(context) {
  ctx = context;
  window.addEventListener('pagehide', () => leave('ended'));
}
