// Данные и протокол поверх Net: личные сообщения, серверы с каналами, очередь доставки (outbox),
// досылка пропущенного между участниками сервера, проверка всех входящих полей.
import { all, one, run, tx, media } from './db.js';
import { uid } from './util.js';
import { createIdentity, loadIdentity, signHello, verifyHello } from './crypto.js';
import { USER_RE } from './net.js';

export const bus = new EventTarget();
const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));

export const state = { me: null, net: null, view: null, typing: new Map(), pendingKeys: new Map() };

const ID_RE = /^[a-z0-9]{6,40}$/;
const MIME_RE = /^(image\/(jpeg|png|webp|gif)|audio\/(webm|mp4|ogg|mpeg|aac))(;\s*codecs="?[a-z0-9.]+"?)?$/i;
const MAX_MEDIA = 8 * 1024 * 1024;
const RESEND_AFTER = 30000;
const SYNC_WINDOW = 14 * 864e5;
const inflight = new Map(); // `${msg}|${u}` -> { c, ts }

export const chatKey = (v) => (v.type === 'dm' ? v.id : '#' + v.id);

// ---------- профиль и ключи ----------
export const getMe = () => one('SELECT * FROM me WHERE id = 1');

export async function createMe(username, name, color) {
  const { pub, priv } = await createIdentity();
  await loadIdentity(priv);
  run('INSERT OR REPLACE INTO me(id, username, name, color, created, pub, priv) VALUES (1,?,?,?,?,?,?)', [username, name, color, Date.now(), pub, priv]);
  ensureContact(username, name);
  return getMe();
}

export async function loadMe() {
  let me = getMe();
  if (!me) return null;
  if (!me.priv) {
    const { pub, priv } = await createIdentity();
    run('UPDATE me SET pub = ?, priv = ? WHERE id = 1', [pub, priv]);
    me = getMe();
  }
  await loadIdentity(me.priv);
  return me;
}

export function updateMe(name, color) {
  run('UPDATE me SET name = ?, color = ? WHERE id = 1', [name, color]);
  state.me = getMe();
  if (state.net) state.net.me = state.me;
  for (const u of state.net?.online() || []) state.net.send(u, { t: 'prof', name, color });
}

const hooks = {
  hello: async (u, nonce) => ({
    t: 'hello', name: state.me.name, color: state.me.color, pub: state.me.pub,
    sig: await signHello(state.me.username, u, nonce),
  }),
  check: async (u, d, nonce) => {
    if (!(await verifyHello(d.pub, d.sig, u, state.me.username, nonce))) return 'bad';
    const c = one('SELECT pub FROM contacts WHERE username = ?', [u]);
    if (c && c.pub && c.pub !== d.pub) {
      state.pendingKeys.set(u, d.pub);
      run('UPDATE contacts SET key_warn = 1 WHERE username = ?', [u]);
      emit('keywarn', u);
      return 'warn';
    }
    ensureContact(u, cleanName(d.name, u), true);
    run('UPDATE contacts SET pub = ?, key_warn = 0 WHERE username = ?', [d.pub, u]);
    return 'ok';
  },
};

export function trustKey(u) {
  const pub = state.pendingKeys.get(u);
  if (!pub) return;
  run('UPDATE contacts SET pub = ?, key_warn = 0 WHERE username = ?', [pub, u]);
  state.pendingKeys.delete(u);
  state.net?.connect(u, true);
  emit('contacts');
}

// ---------- контакты ----------
const cleanName = (n, u) => String(n || '').replace(/[\u0000-\u001f‪-‮⁦-⁩]/g, '').trim().slice(0, 40) || '@' + u;
const hash = (s) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);

export function contact(u) {
  if (state.me && u === state.me.username) return { ...state.me, self: true };
  return one('SELECT * FROM contacts WHERE username = ?', [u]) || { username: u, name: '@' + u, color: hash(u) % 8 };
}

export function ensureContact(u, name, hidden = false) {
  const c = one('SELECT hidden FROM contacts WHERE username = ?', [u]);
  if (!c) {
    run('INSERT INTO contacts(username, name, color, added, hidden) VALUES (?,?,?,?,?)', [u, name || '@' + u, hash(u) % 8, Date.now(), hidden ? 1 : 0]);
    emit('contacts');
  } else if (!hidden && c.hidden) {
    run('UPDATE contacts SET hidden = 0 WHERE username = ?', [u]);
    emit('contacts');
  }
}

export function dmList() {
  return all(`
    SELECT c.*, m.text AS mtext, m.kind AS mkind, m.ts AS mts, m.mine AS mmine, m.status AS mstatus, m.meta AS mmeta
    FROM contacts c
    LEFT JOIN messages m ON m.id = (SELECT id FROM messages WHERE chat = c.username ORDER BY ts DESC LIMIT 1)
    WHERE c.hidden = 0 OR c.username = ? OR m.id IS NOT NULL
    ORDER BY COALESCE(m.ts, c.added) DESC`, [state.me.username]);
}

// Кого держим на связи: личные контакты + участники моих серверов.
export function peersToKeep() {
  const rows = all(`
    SELECT username FROM contacts WHERE hidden = 0
    UNION SELECT m.username FROM members m JOIN members me ON me.gid = m.gid AND me.username = ?
      WHERE m.joined > m.left AND me.joined > me.left`, [state.me.username]);
  return rows.map((r) => r.username).filter((u) => u !== state.me.username);
}

// ---------- серверы ----------
export const groupList = () =>
  all(`SELECT g.*, (SELECT COALESCE(SUM(unread), 0) FROM channels c WHERE c.gid = g.id AND c.deleted = 0) AS unread
       FROM groups g JOIN members m ON m.gid = g.id AND m.username = ? WHERE m.joined > m.left ORDER BY g.created`, [state.me.username]);
export const group = (gid) => one('SELECT * FROM groups WHERE id = ?', [gid]);
export const channels = (gid) => all('SELECT * FROM channels WHERE gid = ? AND deleted = 0 ORDER BY kind DESC, pos, created', [gid]);
export const channel = (id) => one('SELECT * FROM channels WHERE id = ?', [id]);
export const members = (gid) =>
  all(`SELECT m.username, c.name, c.color FROM members m LEFT JOIN contacts c ON c.username = m.username
       WHERE m.gid = ? AND m.joined > m.left ORDER BY c.name`, [gid]);
export const isMember = (gid, u) => !!one('SELECT 1 AS x FROM members WHERE gid = ? AND username = ? AND joined > left', [gid, u]);
const activeMembers = (gid) => members(gid).map((m) => m.username).filter((u) => u !== state.me.username);

export function createGroup(name) {
  const gid = uid();
  const now = Date.now();
  tx(() => {
    run('INSERT INTO groups(id, name, color, owner, created, upd) VALUES (?,?,?,?,?,?)', [gid, name, hash(gid) % 8, state.me.username, now, now]);
    run('INSERT INTO members(gid, username, joined, left) VALUES (?,?,?,0)', [gid, state.me.username, now]);
    run('INSERT INTO channels(id, gid, name, kind, pos, created) VALUES (?,?,?,?,?,?)', [uid(), gid, 'общий', 'text', 0, now]);
    run('INSERT INTO channels(id, gid, name, kind, pos, created) VALUES (?,?,?,?,?,?)', [uid(), gid, 'Голосовой', 'voice', 0, now + 1]);
  });
  emit('groups');
  return gid;
}

export function createChannel(gid, name, kind) {
  const id = uid();
  run('INSERT INTO channels(id, gid, name, kind, pos, created) VALUES (?,?,?,?,?,?)', [id, gid, name, kind, 99, Date.now()]);
  broadcastMeta(gid);
  emit('groups');
  return id;
}

export function deleteChannel(id) {
  const ch = channel(id);
  if (!ch) return;
  run('UPDATE channels SET deleted = ? WHERE id = ?', [Date.now(), id]);
  broadcastMeta(ch.gid);
  emit('groups');
}

export function renameGroup(gid, name) {
  run('UPDATE groups SET name = ?, upd = ? WHERE id = ?', [name, Date.now(), gid]);
  broadcastMeta(gid);
  emit('groups');
}

export function invite(gid, u) {
  ensureContact(u, null, true);
  run('INSERT INTO members(gid, username, joined, left) VALUES (?,?,?,0) ON CONFLICT(gid, username) DO UPDATE SET joined = excluded.joined WHERE joined <= left', [gid, u, Date.now()]);
  broadcastMeta(gid);
  state.net?.connect(u, true);
  emit('groups');
}

export function leaveGroup(gid) {
  run('UPDATE members SET left = ? WHERE gid = ? AND username = ?', [Date.now(), gid, state.me.username]);
  broadcastMeta(gid, true);
  emit('groups');
}

function metaOf(gid) {
  const g = group(gid);
  return {
    t: 'gmeta',
    g: { id: g.id, name: g.name, color: g.color, owner: g.owner, created: g.created, upd: g.upd },
    m: all('SELECT m.username AS u, m.joined, m.left, c.name, c.color FROM members m LEFT JOIN contacts c ON c.username = m.username WHERE m.gid = ?', [gid]),
    ch: all('SELECT id, name, kind, pos, created, deleted FROM channels WHERE gid = ?', [gid]),
  };
}

function broadcastMeta(gid, includeSelfLeft) {
  if (!state.net || !group(gid)) return;
  const meta = metaOf(gid);
  const targets = includeSelfLeft ? meta.m.map((m) => m.u).filter((u) => u !== state.me.username) : activeMembers(gid);
  for (const u of targets) state.net.send(u, meta) || queueCtl(u, meta);
}

function mergeMeta(from, d) {
  const g = d.g || {};
  if (!ID_RE.test(g.id || '') || !Array.isArray(d.m) || !Array.isArray(d.ch)) return;
  const known = group(g.id);
  const m = d.m.filter((x) => x && USER_RE.test(x.u || '')).slice(0, 200);
  const meIn = m.find((x) => x.u === state.me.username);
  // Принимаем от участника сервера, а новый сервер — только если нас в нём действительно добавили.
  if (known ? !isMember(g.id, from) && !(meIn && meIn.joined > meIn.left) : !(meIn && meIn.joined > meIn.left)) return;
  if (!m.some((x) => x.u === from)) return;
  const wasIn = known && isMember(g.id, state.me.username);
  tx(() => {
    const name = cleanName(g.name, 'сервер').slice(0, 60);
    if (!known) {
      run('INSERT INTO groups(id, name, color, owner, created, upd) VALUES (?,?,?,?,?,?)', [g.id, name, (g.color | 0) % 8, USER_RE.test(g.owner || '') ? g.owner : from, Number(g.created) || Date.now(), Number(g.upd) || 0]);
    } else if ((Number(g.upd) || 0) > known.upd) {
      run('UPDATE groups SET name = ?, upd = ? WHERE id = ?', [name, Number(g.upd), g.id]);
    }
    for (const x of m) {
      run(`INSERT INTO members(gid, username, joined, left) VALUES (?,?,?,?)
           ON CONFLICT(gid, username) DO UPDATE SET joined = MAX(joined, excluded.joined), left = MAX(left, excluded.left)`,
      [g.id, x.u, Number(x.joined) || 0, Number(x.left) || 0]);
      if (x.u !== state.me.username && !one('SELECT 1 AS x FROM contacts WHERE username = ?', [x.u])) {
        run('INSERT INTO contacts(username, name, color, added, hidden) VALUES (?,?,?,?,1)', [x.u, cleanName(x.name, x.u), (x.color | 0) % 8, Date.now()]);
      }
    }
    for (const c of d.ch.slice(0, 100)) {
      if (!c || !ID_RE.test(c.id || '') || !['text', 'voice'].includes(c.kind)) continue;
      run(`INSERT INTO channels(id, gid, name, kind, pos, created, deleted) VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET deleted = MAX(deleted, excluded.deleted)`,
      [c.id, g.id, cleanName(c.name, 'канал').slice(0, 40), c.kind, c.pos | 0, Number(c.created) || 0, Number(c.deleted) || 0]);
    }
  });
  const nowIn = isMember(g.id, state.me.username);
  if (nowIn && !wasIn) emit('joined', g.id);
  emit('groups');
  if (nowIn) for (const u of activeMembers(g.id)) state.net?.connect(u);
}

// ---------- приглашения по ссылке ----------
const INV_KEY = 'xabar-invite';
export function setInvite(gid, from) {
  localStorage.setItem(INV_KEY, JSON.stringify({ gid, from, ts: Date.now() }));
  ensureContact(from, null, true);
  state.net?.connect(from, true);
}
function tryInvite(u) {
  try {
    const inv = JSON.parse(localStorage.getItem(INV_KEY) || 'null');
    if (!inv || Date.now() - inv.ts > 864e5) return localStorage.removeItem(INV_KEY);
    if (inv.from === u) state.net.send(u, { t: 'gjoin', gid: inv.gid });
  } catch {}
}
export const pendingInvite = () => {
  try {
    return JSON.parse(localStorage.getItem(INV_KEY) || 'null');
  } catch {
    return null;
  }
};

// ---------- сообщения ----------
export const messages = (chat, before = Infinity, limit = 60) =>
  all('SELECT * FROM messages WHERE chat = ? AND ts < ? ORDER BY ts DESC LIMIT ?', [chat, before === Infinity ? 8e15 : before, limit]).reverse();
export const message = (id) => one('SELECT * FROM messages WHERE id = ?', [id]);

function insertMessage(m) {
  return run(
    `INSERT OR IGNORE INTO messages(id, chat, mine, kind, text, ts, status, reply_to, mime, duration, wave, meta, author, gid)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [m.id, m.chat, m.mine, m.kind, m.text, m.ts, m.status, m.reply_to, m.mime, m.duration, m.wave, m.meta, m.author, m.gid]
  );
}

export async function sendMessage(view, p) {
  const id = uid();
  const me = state.me.username;
  const dm = view.type === 'dm';
  const ch = dm ? null : channel(view.id);
  const self = dm && view.id === me;
  if (p.blob) await media.put(id, p.blob);
  const m = {
    id, chat: chatKey(view), mine: 1, kind: p.kind || 'text', text: p.text || '', ts: Date.now(), status: self ? 2 : 0,
    reply_to: p.reply || null, mime: p.mime || null, duration: p.duration ?? null, wave: p.wave || null,
    meta: p.meta ? JSON.stringify(p.meta) : null, author: me, gid: ch ? ch.gid : null,
  };
  const rcpts = self ? [] : dm ? [view.id] : activeMembers(ch.gid);
  tx(() => {
    insertMessage(m);
    for (const u of rcpts) run('INSERT OR IGNORE INTO outbox(msg, rcpt) VALUES (?,?)', [id, u]);
  });
  emit('message', { chat: m.chat, id, mine: true });
  for (const u of rcpts) state.net?.isOnline(u) ? deliver(u, m) : state.net?.connect(u);
}

async function wire(m) {
  const p = {
    t: m.gid ? 'gmsg' : 'msg', id: m.id, kind: m.kind, text: m.text, ts: m.ts, reply: m.reply_to,
    mime: m.mime, duration: m.duration, wave: m.wave, meta: m.meta,
  };
  if (m.gid) Object.assign(p, { gid: m.gid, ch: m.chat.slice(1), author: m.author });
  if (m.mime) {
    const blob = await media.get(m.id);
    if (blob && blob.size <= MAX_MEDIA) p.data = await blob.arrayBuffer();
  }
  return p;
}

async function deliver(u, m) {
  const key = `${m.id}|${u}`;
  const f = inflight.get(key);
  const c0 = state.net?.best(u);
  if (!c0) return false;
  if (f && f.c === c0 && c0.open && Date.now() - f.ts < RESEND_AFTER) return true; // уже в пути
  inflight.set(key, { c: c0, ts: Date.now() });
  const c = state.net.send(u, await wire(m));
  if (!c) inflight.delete(key);
  return !!c;
}

export async function flushOutbox(u) {
  const rows = all('SELECT m.* FROM outbox o JOIN messages m ON m.id = o.msg WHERE o.rcpt = ? ORDER BY m.ts LIMIT 200', [u]);
  for (const m of rows) if (!(await deliver(u, m))) return;
  for (const r of all('SELECT id, body FROM ctl WHERE rcpt = ? ORDER BY id', [u])) {
    if (!state.net.send(u, JSON.parse(r.body))) return;
    run('DELETE FROM ctl WHERE id = ?', [r.id]);
  }
}

function queueCtl(u, body) {
  if (body.t === 'gmeta') run("DELETE FROM ctl WHERE rcpt = ? AND body LIKE ?", [u, `%"gmeta"%"id":"${body.g.id}"%`]);
  run('INSERT INTO ctl(rcpt, body) VALUES (?,?)', [u, JSON.stringify(body)]);
}

export function deleteMessage(id, both) {
  const m = message(id);
  if (!m) return;
  tx(() => {
    run('DELETE FROM messages WHERE id = ?', [id]);
    run('DELETE FROM outbox WHERE msg = ?', [id]);
    run('INSERT OR IGNORE INTO tomb(id) VALUES (?)', [id]);
  });
  media.del(id).catch(() => {});
  if (both && m.mine) {
    const rcpts = m.gid ? activeMembers(m.gid) : m.chat === state.me.username ? [] : [m.chat];
    for (const u of rcpts) state.net?.send(u, { t: 'del', id }) || queueCtl(u, { t: 'del', id });
  }
  emit('deleted', { chat: m.chat, id });
}

export function markRead(view) {
  if (!view || document.hidden) return;
  const key = chatKey(view);
  if (view.type === 'ch') {
    run('UPDATE channels SET unread = 0 WHERE id = ? AND unread > 0', [view.id]) && emit('groups');
    run('UPDATE messages SET status = 2 WHERE chat = ? AND mine = 0 AND status < 2', [key]);
    return;
  }
  const unread = all('SELECT id FROM messages WHERE chat = ? AND mine = 0 AND status < 2', [key]);
  run('UPDATE contacts SET unread = 0 WHERE username = ? AND unread > 0', [view.id]);
  if (!unread.length) return emit('contacts');
  run('UPDATE messages SET status = 2 WHERE chat = ? AND mine = 0 AND status < 2', [key]);
  state.net?.send(view.id, { t: 'ack', ids: unread.map((r) => r.id), s: 2 });
  emit('contacts');
}

export function logCall(u, out, meta) {
  ensureContact(u);
  const id = uid();
  insertMessage({ id, chat: u, mine: out ? 1 : 0, kind: 'call', text: '', ts: Date.now(), status: 2, reply_to: null, mime: null, duration: null, wave: null, meta: JSON.stringify(meta), author: out ? state.me.username : u, gid: null });
  const viewing = state.view?.type === 'dm' && state.view.id === u && !document.hidden;
  if (!out && meta.st === 'missed' && !viewing) run('UPDATE contacts SET unread = unread + 1 WHERE username = ?', [u]);
  emit('message', { chat: u, id, mine: out });
}

export function sendTyping(view) {
  if (view.type === 'dm') return view.id !== state.me.username && state.net?.send(view.id, { t: 'typing' });
  const ch = channel(view.id);
  if (ch) for (const u of activeMembers(ch.gid)) state.net?.isOnline(u) && state.net.send(u, { t: 'typing', ch: view.id });
}

export function typers(view) {
  const map = state.typing.get(chatKey(view));
  if (!map) return [];
  const now = Date.now();
  return [...map].filter(([, ts]) => now - ts < 3500).map(([u]) => u);
}

// ---------- проверка входящего ----------
function cleanMsg(d) {
  if (!ID_RE.test(d.id || '') || !['text', 'image', 'voice'].includes(d.kind)) return null;
  let wave = null;
  if (d.kind === 'voice') {
    try {
      const arr = JSON.parse(d.wave || '[]');
      wave = JSON.stringify((Array.isArray(arr) ? arr : []).slice(0, 64).map((h) => Math.max(2, Math.min(28, Number(h) | 0))));
    } catch {
      wave = '[]';
    }
  }
  let meta = null;
  if (d.kind === 'image') {
    try {
      const o = JSON.parse(d.meta || '{}');
      meta = JSON.stringify({ w: Math.min(10000, Number(o.w) | 0), h: Math.min(10000, Number(o.h) | 0) });
    } catch {}
  }
  const hasData = d.data instanceof ArrayBuffer || ArrayBuffer.isView(d.data);
  if (d.kind !== 'text' && (!hasData || !MIME_RE.test(d.mime || '') || d.data.byteLength > MAX_MEDIA)) return null;
  const ts = Number(d.ts);
  return {
    id: d.id, kind: d.kind, text: String(d.text || '').slice(0, 8000),
    ts: Number.isFinite(ts) && ts > 0 ? Math.min(ts, Date.now()) : Date.now(),
    reply_to: ID_RE.test(d.reply || '') ? d.reply : null,
    mime: d.kind === 'text' ? null : d.mime, duration: d.kind === 'voice' ? Math.max(0, Math.min(3600, Number(d.duration) || 0)) : null,
    wave, meta, data: hasData ? d.data : null,
  };
}

async function receive(u, chat, gid, author, c) {
  const tomb = one('SELECT 1 AS x FROM tomb WHERE id = ?', [c.id]);
  if (tomb || message(c.id)) return false;
  if (c.data) await media.put(c.id, new Blob([c.data], { type: c.mime }));
  const added = insertMessage({ ...c, chat, mine: author === state.me.username ? 1 : 0, status: 1, author, gid });
  if (!added) return false;
  const viewing = state.view && chatKey(state.view) === chat && !document.hidden;
  if (!viewing) {
    if (gid) run('UPDATE channels SET unread = unread + 1 WHERE id = ?', [chat.slice(1)]);
    else run('UPDATE contacts SET unread = unread + 1 WHERE username = ?', [u]);
  }
  state.typing.get(chat)?.delete(author);
  emit('message', { chat, id: c.id, mine: false, incoming: true, gid });
  if (viewing) markRead(state.view);
  return true;
}

// ---------- приём ----------
export function attachNet(net) {
  state.net = net;
  net.addEventListener('online', (e) => onOnline(e.detail));
  net.addEventListener('offline', (e) => {
    run('UPDATE contacts SET last_seen = ? WHERE username = ?', [Date.now(), e.detail]);
    emit('presence', e.detail);
  });
  net.addEventListener('data', (e) => onData(e.detail.u, e.detail.d).catch((err) => console.warn('data', err)));
  net.addEventListener('keywarn', (e) => emit('keywarn', e.detail));
  // Повторная доставка: всё, что не подтвердили за 30 с, шлём снова.
  setInterval(() => {
    for (const u of net.online()) flushOutbox(u);
  }, 15000);
}

function onOnline(u) {
  run('UPDATE contacts SET last_seen = ? WHERE username = ?', [Date.now(), u]);
  emit('presence', u);
  flushOutbox(u);
  tryInvite(u);
  // Отметки «прочитано», которые могли не дойти.
  const read = all('SELECT id FROM messages WHERE chat = ? AND mine = 0 AND status = 2 ORDER BY ts DESC LIMIT 100', [u]);
  if (read.length) state.net.send(u, { t: 'ack', ids: read.map((r) => r.id), s: 2 });
  // Общие серверы: мета + список последних сообщений, чтобы собеседник забрал пропущенное.
  for (const g of groupList()) {
    if (!isMember(g.id, u)) continue;
    state.net.send(u, metaOf(g.id));
    const ids = all('SELECT id FROM messages WHERE gid = ? AND ts > ? ORDER BY ts DESC LIMIT 500', [g.id, Date.now() - SYNC_WINDOW]).map((r) => r.id);
    state.net.send(u, { t: 'ginv', gid: g.id, ids });
  }
}

async function onData(u, d) {
  switch (d.t) {
    case 'hello':
    case 'prof': {
      const name = cleanName(d.name, u);
      run('UPDATE contacts SET name = ?, color = ? WHERE username = ?', [name, Math.abs(d.color | 0) % 8, u]);
      emit('contacts');
      emit('groups');
      break;
    }
    case 'msg': {
      const c = cleanMsg(d);
      if (!c) return;
      ensureContact(u);
      await receive(u, u, null, u, c);
      state.net.send(u, { t: 'ack', ids: [c.id], s: 1 });
      break;
    }
    case 'gmsg': {
      const c = cleanMsg(d);
      const ch = ID_RE.test(d.ch || '') && channel(d.ch);
      if (!c || !ch || ch.gid !== d.gid || ch.kind !== 'text' || !isMember(ch.gid, u)) return;
      const author = USER_RE.test(d.author || '') ? d.author : u;
      if (author !== u && !isMember(ch.gid, author) && !one('SELECT 1 AS x FROM members WHERE gid = ? AND username = ?', [ch.gid, author])) return;
      await receive(u, '#' + ch.id, ch.gid, author, c);
      state.net.send(u, { t: 'ack', ids: [c.id], s: 1 });
      break;
    }
    case 'ack': {
      const ids = (Array.isArray(d.ids) ? d.ids : []).filter((x) => typeof x === 'string' && ID_RE.test(x)).slice(0, 500);
      const s = d.s === 2 ? 2 : 1;
      tx(() => {
        for (const id of ids) {
          run('DELETE FROM outbox WHERE msg = ? AND rcpt = ?', [id, u]);
          run('UPDATE messages SET status = MAX(status, ?) WHERE id = ? AND mine = 1 AND (chat = ? OR gid IS NOT NULL)', [s, id, u]);
          inflight.delete(`${id}|${u}`);
        }
      });
      emit('status', { ids });
      break;
    }
    case 'typing': {
      let chat = u;
      if (d.ch) {
        const ch = ID_RE.test(d.ch) && channel(d.ch);
        if (!ch || !isMember(ch.gid, u)) return;
        chat = '#' + ch.id;
      }
      if (!state.typing.has(chat)) state.typing.set(chat, new Map());
      state.typing.get(chat).set(u, Date.now());
      emit('typing', { chat, u });
      setTimeout(() => emit('typing', { chat, u }), 3600);
      break;
    }
    case 'del': {
      const m = ID_RE.test(d.id || '') && message(d.id);
      if (!m || m.author !== u) return;
      tx(() => {
        run('DELETE FROM messages WHERE id = ?', [d.id]);
        run('INSERT OR IGNORE INTO tomb(id) VALUES (?)', [d.id]);
      });
      media.del(d.id).catch(() => {});
      emit('deleted', { chat: m.chat, id: d.id });
      break;
    }
    case 'gmeta':
      mergeMeta(u, d);
      break;
    case 'gjoin': {
      if (!ID_RE.test(d.gid || '') || !group(d.gid) || !isMember(d.gid, state.me.username)) return;
      run(`INSERT INTO members(gid, username, joined, left) VALUES (?,?,?,0)
           ON CONFLICT(gid, username) DO UPDATE SET joined = excluded.joined WHERE joined <= left`, [d.gid, u, Date.now()]);
      broadcastMeta(d.gid);
      emit('groups');
      break;
    }
    case 'ginv': {
      if (!ID_RE.test(d.gid || '') || !isMember(d.gid, u) || !isMember(d.gid, state.me.username)) return;
      const ids = (Array.isArray(d.ids) ? d.ids : []).filter((x) => typeof x === 'string' && ID_RE.test(x)).slice(0, 500);
      const missing = ids.filter((id) => !message(id) && !one('SELECT 1 AS x FROM tomb WHERE id = ?', [id])).slice(0, 200);
      if (missing.length) state.net.send(u, { t: 'gwant', gid: d.gid, ids: missing });
      break;
    }
    case 'gwant': {
      if (!ID_RE.test(d.gid || '') || !isMember(d.gid, u)) return;
      const ids = (Array.isArray(d.ids) ? d.ids : []).filter((x) => typeof x === 'string' && ID_RE.test(x)).slice(0, 200);
      for (const id of ids) {
        const m = message(id);
        if (m && m.gid === d.gid && m.kind !== 'call') state.net.send(u, await wire(m));
      }
      break;
    }
    case 'leave':
      if (d.gid && ID_RE.test(d.gid) && isMember(d.gid, u)) emit('groups');
      break;
    case 'vs':
    case 'ring':
    case 'ringx':
      emit('rtc', { u, d });
      break;
  }
}

export { hooks as netHooks };
