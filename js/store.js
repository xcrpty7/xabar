// Данные + протокол сообщений поверх Net. UI подписывается на события store.
import { all, one, run, media } from './db.js';
import { uid } from './util.js';

export const bus = new EventTarget();
const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));

export const state = { me: null, net: null, open: null, typing: new Map() };

export const getMe = () => one('SELECT * FROM me WHERE id = 1');

export function saveMe(username, name, color) {
  run('INSERT OR REPLACE INTO me(id, username, name, color, created) VALUES (1, ?, ?, ?, ?)', [username, name, color, Date.now()]);
  ensureContact(username, 'Избранное');
}

export function contact(u) {
  if (state.me && u === state.me.username) return { username: u, name: 'Избранное', color: 2, self: true };
  return one('SELECT * FROM contacts WHERE username = ?', [u]) || { username: u, name: '@' + u, color: 0 };
}

export function ensureContact(u, name) {
  if (!one('SELECT 1 AS x FROM contacts WHERE username = ?', [u])) {
    run('INSERT INTO contacts(username, name, color, added) VALUES (?, ?, ?, ?)', [u, name || '@' + u, hash(u) % 8, Date.now()]);
    emit('contacts');
  }
}

const hash = (s) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);

export function chatList() {
  return all(`
    SELECT c.*, m.text AS mtext, m.kind AS mkind, m.ts AS mts, m.mine AS mmine, m.status AS mstatus, m.meta AS mmeta
    FROM contacts c
    LEFT JOIN messages m ON m.id = (SELECT id FROM messages WHERE chat = c.username ORDER BY ts DESC LIMIT 1)
    ORDER BY COALESCE(m.ts, c.added) DESC`);
}

export const messages = (u, before = Infinity, limit = 60) =>
  all('SELECT * FROM messages WHERE chat = ? AND ts < ? ORDER BY ts DESC LIMIT ?', [u, before === Infinity ? 8e15 : before, limit]).reverse();

export const message = (id) => one('SELECT * FROM messages WHERE id = ?', [id]);

// ---- отправка ----
export async function sendMessage(u, { kind = 'text', text = '', blob = null, mime = null, duration = null, wave = null, meta = null, reply = null }) {
  const id = uid();
  const self = u === state.me.username;
  const ts = Date.now();
  if (blob) await media.put(id, blob);
  run(
    'INSERT INTO messages(id, chat, mine, kind, text, ts, status, reply_to, mime, duration, wave, meta) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [id, u, 1, kind, text, ts, self ? 2 : 0, reply, mime, duration, wave, meta ? JSON.stringify(meta) : null]
  );
  emit('message', { u, id, mine: true });
  if (!self) await deliver(u, message(id));
  else state.net?.connect(u);
}

async function deliver(u, m) {
  if (!state.net || !state.net.isOnline(u)) {
    state.net?.connect(u);
    return false;
  }
  const payload = {
    t: 'msg', id: m.id, kind: m.kind, text: m.text, ts: m.ts, reply: m.reply_to,
    mime: m.mime, duration: m.duration, wave: m.wave, meta: m.meta,
  };
  if (m.mime) {
    const blob = await media.get(m.id);
    if (blob) payload.data = await blob.arrayBuffer();
  }
  return state.net.send(u, payload);
}

export async function flushQueue(u) {
  const pending = all('SELECT * FROM messages WHERE chat = ? AND mine = 1 AND status = 0 ORDER BY ts', [u]);
  for (const m of pending) if (!(await deliver(u, m))) break;
}

export function deleteMessage(id, both) {
  const m = message(id);
  if (!m) return;
  run('DELETE FROM messages WHERE id = ?', [id]);
  media.del(id).catch(() => {});
  if (both && m.chat !== state.me.username) state.net.send(m.chat, { t: 'del', id });
  emit('deleted', { u: m.chat, id });
}

export function markRead(u) {
  if (!document.hasFocus() && document.hidden) return;
  const unread = all('SELECT id FROM messages WHERE chat = ? AND mine = 0 AND status < 2', [u]);
  run('UPDATE contacts SET unread = 0 WHERE username = ?', [u]);
  if (!unread.length) return emit('contacts');
  run('UPDATE messages SET status = 2 WHERE chat = ? AND mine = 0 AND status < 2', [u]);
  state.net?.send(u, { t: 'ack', ids: unread.map((r) => r.id), s: 2 });
  emit('contacts');
}

export function logCall(u, out, meta) {
  ensureContact(u);
  const id = uid();
  run('INSERT INTO messages(id, chat, mine, kind, text, ts, status, meta) VALUES (?,?,?,?,?,?,?,?)', [
    id, u, out ? 1 : 0, 'call', '', Date.now(), 2, JSON.stringify(meta),
  ]);
  if (!out && meta.st === 'missed' && state.open !== u) run('UPDATE contacts SET unread = unread + 1 WHERE username = ?', [u]);
  emit('message', { u, id, mine: out });
}

// ---- приём ----
export function attachNet(net) {
  state.net = net;
  net.addEventListener('online', (e) => {
    emit('presence', e.detail);
    flushQueue(e.detail);
  });
  net.addEventListener('offline', (e) => {
    run('UPDATE contacts SET last_seen = ? WHERE username = ?', [Date.now(), e.detail]);
    emit('presence', e.detail);
  });
  net.addEventListener('data', (e) => onData(e.detail.u, e.detail.d));
}

async function onData(u, d) {
  switch (d.t) {
    case 'hello': {
      const name = String(d.name || '').slice(0, 64) || '@' + u;
      ensureContact(u, name);
      run('UPDATE contacts SET name = ?, color = ? WHERE username = ?', [name, (d.color | 0) % 8, u]);
      emit('contacts');
      emit('presence', u);
      flushQueue(u);
      break;
    }
    case 'msg': {
      if (typeof d.id !== 'string' || !['text', 'image', 'voice'].includes(d.kind)) return;
      ensureContact(u);
      if (!message(d.id)) {
        if (d.data) await media.put(d.id, new Blob([d.data], { type: d.mime || 'application/octet-stream' }));
        run(
          'INSERT INTO messages(id, chat, mine, kind, text, ts, status, reply_to, mime, duration, wave, meta) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
          [d.id, u, 0, d.kind, String(d.text || '').slice(0, 8000), Math.min(Number(d.ts) || Date.now(), Date.now()), 1,
            d.reply || null, d.mime || null, d.duration || null, d.wave || null, d.meta || null]
        );
        const reading = state.open === u && !document.hidden;
        if (!reading) run('UPDATE contacts SET unread = unread + 1 WHERE username = ?', [u]);
        state.typing.delete(u);
        emit('message', { u, id: d.id, mine: false, incoming: true });
      }
      state.net.send(u, { t: 'ack', ids: [d.id], s: 1 });
      if (state.open === u && !document.hidden) markRead(u);
      break;
    }
    case 'ack': {
      const ids = (Array.isArray(d.ids) ? d.ids : []).filter((x) => typeof x === 'string').slice(0, 500);
      for (const id of ids) run('UPDATE messages SET status = MAX(status, ?) WHERE id = ? AND chat = ? AND mine = 1', [d.s === 2 ? 2 : 1, id, u]);
      emit('status', { u, ids });
      break;
    }
    case 'typing':
      state.typing.set(u, Date.now());
      emit('typing', u);
      setTimeout(() => emit('typing', u), 3200);
      break;
    case 'del': {
      const m = message(d.id);
      if (m && m.chat === u) {
        run('DELETE FROM messages WHERE id = ?', [d.id]);
        media.del(d.id).catch(() => {});
        emit('deleted', { u, id: d.id });
      }
      break;
    }
    case 'cx':
      emit('signal', { u, d });
      break;
  }
}

export const isTyping = (u) => Date.now() - (state.typing.get(u) || 0) < 3200;
