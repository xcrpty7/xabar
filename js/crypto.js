// Ключ устройства (ECDSA P-256). Ник без пароля можно занять, пока вы офлайн, —
// поэтому собеседники запоминают ваш ключ при первом контакте (TOFU) и проверяют подпись в каждом hello.
const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };
const enc = new TextEncoder();
let privKey = null;

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

// Открытый ключ в формате «x.y» (base64url координат из JWK), как его выдаёт createIdentity.
export const isPub = (s) => typeof s === 'string' && /^[\w-]{43}\.[\w-]{43}$/.test(s);

export async function createIdentity() {
  const kp = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const pub = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
  return { pub: `${pub.x}.${pub.y}`, priv: JSON.stringify(priv) };
}

export async function loadIdentity(privJson) {
  privKey = await crypto.subtle.importKey('jwk', JSON.parse(privJson), ALG, false, ['sign']);
}

// Импортированные ключи собеседников: при досылке одного автора проверяем десятки подписей подряд.
const keys = new Map();
async function pubKey(pub) {
  let k = keys.get(pub);
  if (!k) {
    const [x, y] = pub.split('.');
    k = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x, y, ext: true }, ALG, false, ['verify']);
    if (keys.size > 500) keys.clear();
    keys.set(pub, k);
  }
  return k;
}

async function verify(pub, sig, data) {
  try {
    if (typeof pub !== 'string' || typeof sig !== 'string' || pub.length > 200 || sig.length > 200) return false;
    return await crypto.subtle.verify(SIGN, await pubKey(pub), unb64(sig), data);
  } catch {
    return false;
  }
}

const payload = (from, to, nonce) => enc.encode(`xabar1|${from}|${to}|${nonce}`);

export async function signHello(from, to, nonce) {
  return b64(await crypto.subtle.sign(SIGN, privKey, payload(from, to, nonce)));
}

export const verifyHello = (pub, sig, from, to, nonce) => verify(pub, sig, payload(from, to, nonce));

// Сообщение канала: подпись автора, чтобы его можно было переслать через других участников.
// Строка: xabar-m2|id|gid|ch|author|ts|kind|sha256hex(JSON[text, reply_to, mime, duration, wave, meta] + '\0' + data).
// Поля — уже нормализованные (store.normWave/normMeta/…): у отправителя и у каждого получателя они совпадают.
const bytesOf = (d) =>
  d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(0);

async function msgPayload(m) {
  const t = enc.encode(JSON.stringify([m.text || '', m.reply_to || null, m.mime || null, m.duration ?? null, m.wave || null, m.meta || null]));
  const d = bytesOf(m.data);
  const body = new Uint8Array(t.length + 1 + d.length);
  body.set(t, 0);
  body.set(d, t.length + 1);
  const h = hex(await crypto.subtle.digest('SHA-256', body));
  return enc.encode(`xabar-m2|${m.id}|${m.gid}|${m.ch}|${m.author}|${m.ts}|${m.kind}|${h}`);
}

export async function signMsg(m) {
  return b64(await crypto.subtle.sign(SIGN, privKey, await msgPayload(m)));
}

export async function verifyMsg(pub, sig, m) {
  try {
    return await verify(pub, sig, await msgPayload(m));
  } catch {
    return false;
  }
}

// Короткий «код безопасности» для сверки голосом: 4 группы по 4 цифры.
export async function fingerprint(pubA, pubB) {
  const [a, b] = [pubA, pubB].sort();
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(a + '|' + b)));
  const groups = [];
  for (let i = 0; i < 4; i++) groups.push(String(((h[i * 2] << 8) | h[i * 2 + 1]) % 10000).padStart(4, '0'));
  return groups.join(' ');
}
