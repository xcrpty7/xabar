// Ключ устройства (ECDSA P-256). Ник без пароля можно занять, пока вы офлайн, —
// поэтому собеседники запоминают ваш ключ при первом контакте (TOFU) и проверяют подпись в каждом hello.
const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };
const enc = new TextEncoder();
let privKey = null;

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function createIdentity() {
  const kp = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const pub = await crypto.subtle.exportKey('jwk', kp.publicKey);
  const priv = await crypto.subtle.exportKey('jwk', kp.privateKey);
  return { pub: `${pub.x}.${pub.y}`, priv: JSON.stringify(priv) };
}

export async function loadIdentity(privJson) {
  privKey = await crypto.subtle.importKey('jwk', JSON.parse(privJson), ALG, false, ['sign']);
}

const payload = (from, to, nonce) => enc.encode(`xabar1|${from}|${to}|${nonce}`);

export async function signHello(from, to, nonce) {
  return b64(await crypto.subtle.sign(SIGN, privKey, payload(from, to, nonce)));
}

export async function verifyHello(pub, sig, from, to, nonce) {
  try {
    if (typeof pub !== 'string' || typeof sig !== 'string' || pub.length > 200 || sig.length > 200) return false;
    const [x, y] = pub.split('.');
    const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x, y, ext: true }, ALG, false, ['verify']);
    return await crypto.subtle.verify(SIGN, key, unb64(sig), payload(from, to, nonce));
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
