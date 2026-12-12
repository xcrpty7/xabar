// SQLite (sql.js, WASM) в браузере. База целиком хранится в IndexedDB,
// медиа (голосовые, фото) — отдельно в IndexedDB, чтобы снимок базы оставался маленьким.
const IDB_NAME = 'xabar';
let idbP = null;
let SQL = null;
let db = null;
let saveTimer = null;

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
  });
}

export const media = {
  put: (id, blob) => idbReq('media', 'readwrite', (s) => s.put(blob, id)),
  get: (id) => idbReq('media', 'readonly', (s) => s.get(id)),
  del: (id) => idbReq('media', 'readwrite', (s) => s.delete(id)),
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS me(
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
CREATE INDEX IF NOT EXISTS ix_msg_pending ON messages(chat, mine, status);
`;

export async function openDb() {
  SQL = await window.initSqlJs({ locateFile: (f) => `vendor/${f}` });
  const saved = await idbReq('kv', 'readonly', (s) => s.get('db'));
  db = saved ? new SQL.Database(new Uint8Array(saved)) : new SQL.Database();
  db.exec(SCHEMA);
  window.addEventListener('pagehide', flush);
  document.addEventListener('visibilitychange', () => document.hidden && flush());
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 300);
}

export function flush() {
  clearTimeout(saveTimer);
  if (!db) return Promise.resolve();
  const bytes = db.export();
  return idbReq('kv', 'readwrite', (s) => s.put(bytes.buffer, 'db')).catch((e) =>
    console.error('Не удалось сохранить базу', e)
  );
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

export function exportBytes() {
  return db.export();
}

export async function importBytes(bytes) {
  const test = new SQL.Database(bytes);
  const t = test.exec("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('me','contacts','messages')");
  test.close();
  if (!t[0] || t[0].values.length < 3) throw new Error('Это не база Xabar');
  await idbReq('kv', 'readwrite', (s) => s.put(bytes.buffer, 'db'));
}

export async function wipe() {
  db = null;
  await idbReq('kv', 'readwrite', (s) => s.clear());
  await idbReq('media', 'readwrite', (s) => s.clear());
}
