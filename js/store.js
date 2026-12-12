// Данные и протокол поверх Net: личные сообщения, серверы с каналами, очередь доставки (outbox),
// досылка пропущенного между участниками сервера, проверка всех входящих полей.
import { all, one, run, tx, media, flush } from './db.js';
import { uid } from './util.js';
import { createIdentity, loadIdentity, signHello, verifyHello, signMsg, verifyMsg, isPub } from './crypto.js';
import { USER_RE } from './net.js';

export const bus = new EventTarget();
const emit = (type, detail) => bus.dispatchEvent(new CustomEvent(type, { detail }));

export const state = { me: null, net: null, view: null, typing: new Map(), pendingKeys: new Map() };

const ID_RE = /^[a-z0-9]{6,40}$/;
const MIME_RE = /^(image\/(jpeg|png|webp|gif)|audio\/(webm|mp4|ogg|mpeg|aac))(;\s*codecs="?[a-z0-9.]+"?)?$/i;
const MAX_MEDIA = 8 * 1024 * 1024;
const RESEND_AFTER = 30000;
const SYNC_WINDOW = 14 * 864e5;
const SKEW = 60000; // на сколько чужие часы могут спешить
const WANT_WINDOW = 60000;
const inflight = new Map(); // `${msg}|${u}` -> { c, ts }
const wanted = new Map(); // id -> { t: когда попросили, first, gid, u: у кого } — один id у одного участника за окно

// Цвет от чужого пира: только 0..7 (отрицательный ломал GRADS[color % 8]).
const color8 = (c) => Math.abs(c | 0) % 8;
// Метка времени от чужого пира: не дальше SKEW в будущее; отрицательные и нечисловые -> 0.
const stamp = (v) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(n, Date.now() + SKEW) : 0;
};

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
      // Про этот ключ уже предупредили — не повторяем на каждой попытке соединения.
      if (state.pendingKeys.get(u) !== d.pub) {
        state.pendingKeys.set(u, d.pub);
        run('UPDATE contacts SET key_warn = 1 WHERE username = ?', [u]);
        emit('keywarn', u);
      }
      return 'warn';
    }
    ensureContact(u, cleanName(d.name, u), true);
    run('UPDATE contacts SET pub = ?, key_warn = 0 WHERE username = ?', [d.pub, u]);
    state.pendingKeys.delete(u); // вернулся со старым ключом: новый снова покажет предупреждение
    return 'ok';
  },
};

export function trustKey(u) {
  const pub = state.pendingKeys.get(u);
  if (!pub) return;
  run('UPDATE contacts SET pub = ?, key_warn = 0 WHERE username = ?', [pub, u]);
  state.pendingKeys.delete(u);
  state.net?.connect(u, 'trust');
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
  // joined > left, даже если его left пришёл из спешащих часов.
  run(`INSERT INTO members(gid, username, joined, left) VALUES (?,?,?,0)
       ON CONFLICT(gid, username) DO UPDATE SET joined = MAX(excluded.joined, COALESCE(left, 0) + 1) WHERE joined <= left`, [gid, u, Date.now()]);
  broadcastMeta(gid);
  state.net?.connect(u, true);
  emit('groups');
}

export function leaveGroup(gid) {
  // left > joined, даже если часы пригласившего спешили и наш joined в будущем.
  run('UPDATE members SET left = MAX(?, COALESCE(joined, 0) + 1) WHERE gid = ? AND username = ?', [Date.now(), gid, state.me.username]);
  if (pendingInvite()?.gid === gid) dropInvite();
  broadcastMeta(gid, true);
  emit('groups');
}

function metaOf(gid) {
  const g = group(gid);
  return {
    t: 'gmeta',
    g: { id: g.id, name: g.name, color: g.color, owner: g.owner, created: g.created, upd: g.upd },
    // pub — известные нам ключи участников (свой — из me): по ним проверяют подписи пересланных сообщений.
    m: all('SELECT m.username AS u, m.joined, m.left, c.name, c.color, c.pub FROM members m LEFT JOIN contacts c ON c.username = m.username WHERE m.gid = ?', [gid])
      .map((r) => (r.u === state.me.username ? { ...r, name: state.me.name, color: state.me.color, pub: state.me.pub } : r)),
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
  const me = state.me.username;
  const known = group(g.id);
  const rows = d.m
    .filter((x) => x && USER_RE.test(x.u || ''))
    .slice(0, 200)
    .map((x) => ({ u: x.u, joined: stamp(x.joined), left: stamp(x.left), name: x.name, color: x.color, pub: x.pub }));
  const meIn = rows.find((x) => x.u === me);
  const invited = !!meIn && meIn.joined > meIn.left;
  // Всё принимаем от участника сервера, а новый сервер — только если нас в нём действительно добавили.
  const trusted = known ? isMember(g.id, from) : invited;
  // gid есть в каждой ссылке-приглашении: не участник (по нашей базе) может лишь вернуть нас, как gjoin,
  // — берём только строки «я» и отправителя, без названия, upd и каналов.
  if (!trusted && !(known && invited && pendingInvite()?.gid === g.id)) return;
  if (!rows.some((x) => x.u === from)) return;
  const m = trusted ? rows : rows.filter((x) => x.u === me || x.u === from);
  const wasIn = known && isMember(g.id, me);
  tx(() => {
    const name = cleanName(g.name, 'сервер').slice(0, 60);
    const upd = stamp(g.upd);
    if (!known) {
      run('INSERT INTO groups(id, name, color, owner, created, upd) VALUES (?,?,?,?,?,?)', [g.id, name, color8(g.color), USER_RE.test(g.owner || '') ? g.owner : from, stamp(g.created) || Date.now(), upd]);
    } else if (trusted && upd > known.upd) {
      run('UPDATE groups SET name = ?, upd = ? WHERE id = ?', [name, upd, g.id]);
    }
    for (const x of m) {
      // О своём выходе участник говорит сам — верим, даже если наш joined для него больше (спешащие часы).
      const selfLeft = x.u === from && x.left > x.joined ? ', joined + 1' : '';
      // Про нас самих: вернуть в сервер может только тот, кто видел наш последний выход (excluded.left >= left),
      // — иначе отставший участник с устаревшей метой (или спешащими часами) вернул бы нас после выхода.
      const joinedSql = x.u === me ? 'CASE WHEN excluded.left >= left THEN MAX(joined, excluded.joined) ELSE joined END' : 'MAX(joined, excluded.joined)';
      run(`INSERT INTO members(gid, username, joined, left) VALUES (?,?,?,?)
           ON CONFLICT(gid, username) DO UPDATE SET joined = ${joinedSql}, left = MAX(left, excluded.left${selfLeft})`,
      [g.id, x.u, x.joined, x.left]);
      if (x.u === me) continue;
      if (!one('SELECT 1 AS x FROM contacts WHERE username = ?', [x.u])) {
        run('INSERT INTO contacts(username, name, color, added, hidden) VALUES (?,?,?,?,1)', [x.u, cleanName(x.name, x.u), color8(x.color), Date.now()]);
      }
      // Ключи из меты не берём: участник мог бы подсунуть свой ключ под чужим ником и потом
      // пересылать «от его имени». Ключ закрепляется только прямым рукопожатием (hooks.check).
    }
    if (!trusted) return;
    for (const c of d.ch.slice(0, 100)) {
      if (!c || !ID_RE.test(c.id || '') || !['text', 'voice'].includes(c.kind)) continue;
      run(`INSERT INTO channels(id, gid, name, kind, pos, created, deleted) VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET deleted = MAX(deleted, excluded.deleted)`,
      [c.id, g.id, cleanName(c.name, 'канал').slice(0, 40), c.kind, c.pos | 0, stamp(c.created), stamp(c.deleted)]);
    }
  });
  const nowIn = isMember(g.id, me);
  if (nowIn && !wasIn) {
    if (pendingInvite()?.gid === g.id) dropInvite(); // иначе tryInvite снова шлёт gjoin после выхода
    broadcastMeta(g.id); // сообщаем, что мы в сервере, и заменяем в очереди ctl старое «я вышел»
    emit('joined', g.id);
  }
  emit('groups');
  if (nowIn) for (const u of activeMembers(g.id)) state.net?.connect(u);
}

// ---------- приглашения по ссылке ----------
const INV_KEY = 'xabar-invite';
const dropInvite = () => {
  try {
    localStorage.removeItem(INV_KEY);
  } catch {}
};
export function setInvite(gid, from) {
  localStorage.setItem(INV_KEY, JSON.stringify({ gid, from, ts: Date.now() }));
  ensureContact(from, null, true);
  state.net?.connect(from, true);
}
function tryInvite(u) {
  try {
    const inv = JSON.parse(localStorage.getItem(INV_KEY) || 'null');
    if (!inv || Date.now() - inv.ts > 864e5) return localStorage.removeItem(INV_KEY);
    // Уже в этом сервере (открыли ссылку на свой) — приглашение больше не нужно, иначе после выхода вернёт.
    if (group(inv.gid) && isMember(inv.gid, state.me.username)) return dropInvite();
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
    `INSERT OR IGNORE INTO messages(id, chat, mine, kind, text, ts, status, reply_to, mime, duration, wave, meta, author, gid, sig, sts)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [m.id, m.chat, m.mine, m.kind, m.text, m.ts, m.status, m.reply_to, m.mime, m.duration, m.wave, m.meta, m.author, m.gid, m.sig ?? null, m.sts ?? null]
  );
}

export async function sendMessage(view, p) {
  const id = uid();
  const me = state.me.username;
  const dm = view.type === 'dm';
  const ch = dm ? null : channel(view.id);
  const self = dm && view.id === me;
  if (p.blob) await media.put(id, p.blob);
  const kind = p.kind || 'text';
  const text = p.text || '';
  const ts = Date.now();
  // Поля сразу в нормализованном виде — ровно такими их увидит и проверит каждый получатель.
  const f = {
    reply_to: ID_RE.test(p.reply || '') ? p.reply : null,
    mime: kind === 'text' ? null : p.mime || null,
    duration: kind === 'voice' ? normDuration(p.duration) : null,
    wave: kind === 'voice' ? normWave(p.wave) : null,
    meta: kind === 'image' ? normMeta(p.meta ? JSON.stringify(p.meta) : null) : null,
  };
  // Подпись автора: по ней участники примут сообщение канала и тогда, когда его перешлёт другой участник.
  let sig = null;
  if (ch) {
    try {
      sig = await signMsg({ id, gid: ch.gid, ch: ch.id, author: me, ts, kind, text, ...f, data: p.blob ? await p.blob.arrayBuffer() : null });
    } catch (e) {
      console.warn('sign', e);
    }
  }
  const m = {
    id, chat: chatKey(view), mine: 1, kind, text, ts, status: self ? 2 : 0,
    ...f, author: me, gid: ch ? ch.gid : null, sig, sts: sig ? ts : null,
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
  if (m.gid) {
    Object.assign(p, { gid: m.gid, ch: m.chat.slice(1), author: m.author });
    // ts — исходный, под которым автор подписал (у себя для показа храним не позже «сейчас»).
    if (m.sig) Object.assign(p, { sig: m.sig, ts: m.sts || m.ts });
  }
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
  ackLater(view.id, unread.map((r) => r.id), 2);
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
// Нормализация полей: ей же пользуется отправитель перед подписью — у всех получается одна и та же строка.
function normWave(w) {
  try {
    const arr = JSON.parse(w || '[]');
    return JSON.stringify((Array.isArray(arr) ? arr : []).slice(0, 64).map((h) => Math.max(2, Math.min(28, Number(h) | 0))));
  } catch {
    return '[]';
  }
}
function normMeta(s) {
  try {
    const o = JSON.parse(s || '{}');
    return JSON.stringify({ w: Math.min(10000, Number(o.w) | 0), h: Math.min(10000, Number(o.h) | 0) });
  } catch {
    return null;
  }
}
const normDuration = (x) => Math.max(0, Math.min(3600, Number(x) || 0));

function cleanMsg(d) {
  if (!ID_RE.test(d.id || '') || !['text', 'image', 'voice'].includes(d.kind)) return null;
  const wave = d.kind === 'voice' ? normWave(d.wave) : null;
  const meta = d.kind === 'image' ? normMeta(d.meta) : null;
  const hasData = d.data instanceof ArrayBuffer || ArrayBuffer.isView(d.data);
  if (d.kind !== 'text' && (!hasData || !MIME_RE.test(d.mime || '') || d.data.byteLength > MAX_MEDIA)) return null;
  const ts = Number(d.ts);
  return {
    id: d.id, kind: d.kind, text: String(d.text || '').slice(0, 8000),
    ts: Number.isFinite(ts) && ts > 0 ? Math.min(ts, Date.now()) : Date.now(),
    reply_to: ID_RE.test(d.reply || '') ? d.reply : null,
    mime: d.kind === 'text' ? null : d.mime, duration: d.kind === 'voice' ? normDuration(d.duration) : null,
    wave, meta, data: hasData && d.kind !== 'text' ? d.data : null,
  };
}

// Подпись сообщения канала. Прямо от автора (author === u: соединение проверено рукопожатием) принимаем
// и без неё; переслал другой участник — нужна верная подпись по закреплённому ключу автора.
// Сохраняем только верную подпись (и ts, под которым она стоит) — чтобы самим пересылать дальше.
async function signedOk(u, author, ch, c, d) {
  if (message(c.id) || one('SELECT 1 AS x FROM tomb WHERE id = ?', [c.id])) return true; // уже есть: receive() пропустит
  const sts = Number(d.ts);
  const pub = author === state.me.username ? state.me.pub : one('SELECT pub FROM contacts WHERE username = ?', [author])?.pub;
  const ok =
    !!pub && typeof d.sig === 'string' && Number.isSafeInteger(sts) && sts > 0 &&
    (await verifyMsg(pub, d.sig, {
      id: c.id, gid: ch.gid, ch: ch.id, author, ts: sts, kind: c.kind, text: c.text,
      reply_to: c.reply_to, mime: c.mime, duration: c.duration, wave: c.wave, meta: c.meta, data: c.data,
    }));
  if (ok) Object.assign(c, { sig: d.sig, sts });
  return ok || author === u;
}

// ---------- подтверждения ----------
// ack уходит только после записи снимка базы в IndexedDB: по ack отправитель удаляет сообщение из outbox,
// а у нас до записи оно жило лишь в памяти (вкладку в фоне могут выгрузить). Копим и шлём пачкой:
// без окна каждое входящее стоило бы полного export() базы (200 сообщений -> 200 снимков).
const ACK_BATCH = 150;
const ackQ = new Map(); // `${s}|${u}` -> { u, s, ids: Set }
let ackBusy = false;

function ackLater(u, ids, s = 1) {
  const k = `${s}|${u}`;
  if (!ackQ.has(k)) ackQ.set(k, { u, s, ids: new Set() });
  for (const id of ids) ackQ.get(k).ids.add(id);
  if (ackBusy) return;
  ackBusy = true;
  setTimeout(sendAcks, ACK_BATCH);
}

async function sendAcks() {
  const batch = [...ackQ.values()];
  ackQ.clear();
  try {
    // Не записали — не подтверждаем: отправитель повторит через 30 с. (undefined — старый db.js из кэша SW.)
    if ((await flush()) !== false) {
      for (const { u, s, ids } of batch) {
        const list = [...ids];
        for (let i = 0; i < list.length; i += 500) state.net?.send(u, { t: 'ack', ids: list.slice(i, i + 500), s });
      }
    }
  } catch (e) {
    console.warn('ack', e);
  }
  // Пришедшее за время записи — следующей пачкой, через то же окно.
  if (ackQ.size) setTimeout(sendAcks, ACK_BATCH);
  else ackBusy = false;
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
  // keywarn от Net не пересылаем: hooks.check уже предупредил, и только один раз на новый ключ.
  // Повторная доставка: всё, что не подтвердили за 30 с, шлём снова.
  setInterval(() => {
    for (const u of net.online()) flushOutbox(u);
    retryWanted();
  }, 15000);
}

// Попросили id у участника, а он не прислал за окно (отвалился, отказ): просим у другого участника в сети.
// Через WANT_GIVEUP бросаем — следующий ginv при появлении участника предложит снова.
const WANT_GIVEUP = 10 * 60000;
function retryWanted() {
  const now = Date.now();
  const again = new Map(); // gid -> { ids, tried: Set }
  for (const [id, w] of wanted) {
    if (message(id) || now - w.first > WANT_GIVEUP) {
      wanted.delete(id);
      continue;
    }
    if (now - w.t < WANT_WINDOW) continue;
    if (!again.has(w.gid)) again.set(w.gid, { ids: [], tried: new Set() });
    again.get(w.gid).ids.push(id);
    again.get(w.gid).tried.add(w.u);
  }
  for (const [gid, { ids, tried }] of again) {
    const online = activeMembers(gid).filter((x) => state.net?.isOnline(x));
    const to = online.find((x) => !tried.has(x)) || online[0];
    if (!to) continue;
    const list = ids.slice(0, 200);
    if (state.net.send(to, { t: 'gwant', gid, ids: list })) for (const id of list) Object.assign(wanted.get(id), { t: now, u: to });
  }
}

function onOnline(u) {
  run('UPDATE contacts SET last_seen = ? WHERE username = ?', [Date.now(), u]);
  emit('presence', u);
  flushOutbox(u);
  tryInvite(u);
  // Отметки «прочитано», которые могли не дойти.
  const read = all('SELECT id FROM messages WHERE chat = ? AND mine = 0 AND status = 2 ORDER BY ts DESC LIMIT 100', [u]);
  if (read.length) ackLater(u, read.map((r) => r.id), 2);
  // Общие серверы: мета + список последних сообщений, чтобы собеседник забрал пропущенное.
  for (const g of groupList()) {
    if (!isMember(g.id, u)) continue;
    state.net.send(u, metaOf(g.id));
    // Только то, что собеседник сможет проверить: с подписью автора или наше собственное.
    const rows = all('SELECT id, author FROM messages WHERE gid = ? AND ts > ? AND (sig IS NOT NULL OR author = ?) ORDER BY ts DESC LIMIT 500',
      [g.id, Date.now() - SYNC_WINDOW, state.me.username]);
    // au — авторы: получатель не будет качать (фото до 8 МБ) то, что не сможет проверить.
    state.net.send(u, { t: 'ginv', gid: g.id, ids: rows.map((r) => r.id), au: rows.map((r) => r.author) });
  }
}

async function onData(u, d) {
  switch (d.t) {
    case 'hello':
    case 'prof': {
      const name = cleanName(d.name, u);
      run('UPDATE contacts SET name = ?, color = ? WHERE username = ?', [name, color8(d.color), u]);
      emit('contacts');
      emit('groups');
      break;
    }
    case 'msg': {
      const c = cleanMsg(d);
      if (!c) return;
      ensureContact(u);
      await receive(u, u, null, u, c);
      ackLater(u, [c.id]);
      break;
    }
    case 'gmsg': {
      const c = cleanMsg(d);
      const ch = ID_RE.test(d.ch || '') && channel(d.ch);
      if (!c || !ch || ch.gid !== d.gid || ch.kind !== 'text' || !isMember(ch.gid, u)) return;
      const author = USER_RE.test(d.author || '') ? d.author : u;
      if (author !== u && !one('SELECT 1 AS x FROM members WHERE gid = ? AND username = ?', [ch.gid, author])) return;
      // Досылка без верной подписи автора: не сохраняем и не подтверждаем — следующий ginv предложит снова.
      if (!(await signedOk(u, author, ch, c, d))) return wanted.delete(c.id);
      await receive(u, '#' + ch.id, ch.gid, author, c);
      wanted.delete(c.id);
      ackLater(u, [c.id]);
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
           ON CONFLICT(gid, username) DO UPDATE SET joined = MAX(excluded.joined, COALESCE(left, 0) + 1) WHERE joined <= left`, [d.gid, u, Date.now()]);
      broadcastMeta(d.gid);
      emit('groups');
      break;
    }
    case 'ginv': {
      if (!ID_RE.test(d.gid || '') || !isMember(d.gid, u) || !isMember(d.gid, state.me.username)) return;
      const raw = Array.isArray(d.ids) ? d.ids.slice(0, 500) : [];
      const au = Array.isArray(d.au) ? d.au : [];
      // Пересланное принимаем только по ключу автора из рукопожатия — без него не качаем зря.
      const checkable = (i) => {
        const a = au[i];
        if (typeof a !== 'string' || a === u) return true; // автор — сам отправитель (или старый клиент без au)
        return a === state.me.username || !!one('SELECT pub FROM contacts WHERE username = ? AND pub IS NOT NULL', [a]);
      };
      const ids = raw.filter((x, i) => typeof x === 'string' && ID_RE.test(x) && checkable(i));
      // ginv приходит от каждого участника в сети: один и тот же id просим у одного, повтор — через минуту.
      const now = Date.now();
      const missing = ids
        .filter((id) => !(now - (wanted.get(id)?.t || 0) < WANT_WINDOW) && !message(id) && !one('SELECT 1 AS x FROM tomb WHERE id = ?', [id]))
        .slice(0, 200);
      if (missing.length && state.net.send(u, { t: 'gwant', gid: d.gid, ids: missing })) for (const id of missing) wanted.set(id, { t: now, first: wanted.get(id)?.first || now, gid: d.gid, u });
      break;
    }
    case 'gwant': {
      if (!ID_RE.test(d.gid || '') || !isMember(d.gid, u)) return;
      const ids = (Array.isArray(d.ids) ? d.ids : []).filter((x) => typeof x === 'string' && ID_RE.test(x)).slice(0, 200);
      for (const id of ids) {
        const m = message(id);
        // Чужое без подписи получатель всё равно отклонит — не гоняем зря (фото до 8 МБ).
        if (m && m.gid === d.gid && m.kind !== 'call' && (m.sig || m.author === state.me.username)) state.net.send(u, await wire(m));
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
