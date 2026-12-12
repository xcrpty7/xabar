// SQLite (sql.js, WASM) в браузере. Снимок базы хранится в IndexedDB,
// медиа (голосовые, фото) — отдельным хранилищем, чтобы снимок оставался маленьким.
const IDB_NAME = 'xabar';
let idbP = null;
let SQL = null;
let db = null;
let saveTimer = null;
let saving = Promise.resolve();
let dirty = false;

function idb() {
  if (!idbP) {
    idbP = new Promise((res, rej) => {
      const r = indexedDB.open(IDB_NAME, 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore('kv');
        r.result.createObjectStore('media');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return idbP;
}

async function idbReq(store, mode, fn) {
  const d = await idb();
  return new Promise((res, rej) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => res(req && req.result);
    tx.onerror = () => rej(tx.error);
    tx.onabort = () => rej(tx.error);
  });
}

export const media = {
  put: (id, blob) => idbReq('media', 'readwrite', (s) => s.put(blob, id)),
  get: (id) => idbReq('media', 'readonly', (s) => s.get(id)),
  del: (id) => idbReq('media', 'readwrite', (s) => s.delete(id)),
};

// Миграции по PRAGMA user_version: каждая выполняется один раз.
const MIGRATIONS = [
  // 1 — первая версия
  `CREATE TABLE IF NOT EXISTS me(
     id INTEGER PRIMARY KEY CHECK(id = 1),
     username TEXT NOT NULL, name TEXT NOT NULL, color INTEGER DEFAULT 0, created INTEGER);
   CREATE TABLE IF NOT EXISTS contacts(
     username TEXT PRIMARY KEY, name TEXT, color INTEGER DEFAULT 0,
     last_seen INTEGER, added INTEGER, unread INTEGER DEFAULT 0);
   CREATE TABLE IF NOT EXISTS messages(
     id TEXT PRIMARY KEY, chat TEXT NOT NULL, mine INTEGER NOT NULL, kind TEXT NOT NULL,
     text TEXT, ts INTEGER NOT NULL, status INTEGER DEFAULT 0, reply_to TEXT,
     mime TEXT, duration REAL, wave TEXT, meta TEXT);
   CREATE INDEX IF NOT EXISTS ix_msg_chat ON messages(chat, ts);
   CREATE INDEX IF NOT EXISTS ix_msg_pending ON messages(chat, mine, status);`,
  // 2 — ключи, серверы (группы), каналы, очередь доставки
  `ALTER TABLE me ADD COLUMN pub TEXT;
   ALTER TABLE me ADD COLUMN priv TEXT;
   ALTER TABLE contacts ADD COLUMN pub TEXT;
   ALTER TABLE contacts ADD COLUMN key_warn INTEGER DEFAULT 0;
   ALTER TABLE contacts ADD COLUMN hidden INTEGER DEFAULT 0;
   ALTER TABLE messages ADD COLUMN author TEXT;
   ALTER TABLE messages ADD COLUMN gid TEXT;
   CREATE TABLE IF NOT EXISTS groups(
     id TEXT PRIMARY KEY, name TEXT NOT NULL, color INTEGER DEFAULT 0, owner TEXT,
     created INTEGER, upd INTEGER DEFAULT 0, left INTEGER DEFAULT 0);
   CREATE TABLE IF NOT EXISTS members(
     gid TEXT NOT NULL, username TEXT NOT NULL, joined INTEGER, left INTEGER DEFAULT 0,
     PRIMARY KEY(gid, username));
   CREATE TABLE IF NOT EXISTS channels(
     id TEXT PRIMARY KEY, gid TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
     pos INTEGER DEFAULT 0, created INTEGER, deleted INTEGER DEFAULT 0, unread INTEGER DEFAULT 0);
   CREATE TABLE IF NOT EXISTS outbox(
     msg TEXT NOT NULL, rcpt TEXT NOT NULL, PRIMARY KEY(msg, rcpt));
   CREATE INDEX IF NOT EXISTS ix_msg_gid ON messages(gid, ts);
   CREATE INDEX IF NOT EXISTS ix_out_rcpt ON outbox(rcpt);
   CREATE TABLE IF NOT EXISTS ctl(id INTEGER PRIMARY KEY AUTOINCREMENT, rcpt TEXT NOT NULL, body TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS tomb(id TEXT PRIMARY KEY);`,
];

export async function openDb() {
  SQL = await window.initSqlJs({ locateFile: (f) => `vendor/${f}` });
  const saved = await idbReq('kv', 'readonly', (s) => s.get('db'));
  db = saved ? new SQL.Database(new Uint8Array(saved)) : new SQL.Database();
  migrate();
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => document.hidden && flush());
}

function migrate() {
  let v = db.exec('PRAGMA user_version')[0].values[0][0];
  // База первой версии создавалась без user_version.
  if (v === 0 && db.exec("SELECT 1 FROM sqlite_master WHERE name = 'messages'").length) v = 1;
  for (let i = v; i < MIGRATIONS.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  if (v < MIGRATIONS.length) scheduleSave();
}

function scheduleSave() {
  dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 400);
}

// Сохранения выстраиваются в цепочку: более старый снимок никогда не перезапишет новый.
export function flush() {
  clearTimeout(saveTimer);
  if (!db || !dirty) return saving;
  dirty = false;
  const bytes = db.export();
  saving = saving
    .then(() => idbReq('kv', 'readwrite', (s) => s.put(bytes.buffer, 'db')))
    .catch((e) => console.error('Не удалось сохранить базу', e));
  return saving;
}

export function all(sql, params = []) {
  const st = db.prepare(sql);
  try {
    st.bind(params);
    const rows = [];
    while (st.step()) rows.push(st.getAsObject());
    return rows;
  } finally {
    st.free();
  }
}

export const one = (sql, params) => all(sql, params)[0] || null;

export function run(sql, params = []) {
  db.run(sql, params);
  scheduleSave();
  return db.getRowsModified();
}

export function tx(fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    scheduleSave();
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export const exportBytes = () => db.export();

export async function importBytes(bytes) {
  const test = new SQL.Database(bytes);
  try {
    const t = test.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('me','contacts','messages')");
    if (!t[0] || t[0].values.length < 3) throw new Error('Это не база Xabar');
  } finally {
    test.close();
  }
  db = null;
  await saving;
  await idbReq('kv', 'readwrite', (s) => s.put(bytes.buffer, 'db'));
}

export async function wipe() {
  db = null;
  clearTimeout(saveTimer);
  await saving;
  await idbReq('kv', 'readwrite', (s) => s.clear());
  await idbReq('media', 'readwrite', (s) => s.clear());
}
