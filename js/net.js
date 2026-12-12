// P2P-транспорт на WebRTC (PeerJS). Сигнальный сервер — бесплатный облачный 0.peerjs.com;
// сообщения, голос и видео идут напрямую между устройствами (DTLS/SRTP), при плохом NAT — через TURN.
export const PREFIX = 'xabar-';
export const pid = (u) => PREFIX + u;
export const USER_RE = /^(?=.{3,24}$)[a-z0-9]+(?:_[a-z0-9]+)*$/; // совпадает с правилами PeerJS

const ICE = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
  ],
  sdpSemantics: 'unified-plan',
};
const OPEN_TIMEOUT = 15000; // неоткрытое соединение закрываем, иначе течёт RTCPeerConnection
const PING_EVERY = 10000;
const DEAD_AFTER = 75000;
const BACKOFF = [3000, 8000, 15000, 30000, 60000];
const RECONNECT = [1500, 3000, 6000, 12000, 30000]; // пауза перед повтором связи с сигнальным сервером
const HANG_MS = 20000; // подключение к сигнальному серверу висит дольше — рвём и пробуем снова
const KEY_PAUSE = 10 * 60000; // ключ не прошёл проверку — сами не звоним (снимает connect(u, true))

export class Net extends EventTarget {
  /** hooks: { hello(u, nonce) -> Promise<object>, check(u, d, myNonce) -> Promise<'ok'|'warn'|'bad'> } */
  constructor(me, hooks) {
    super();
    this.me = me;
    this.hooks = hooks;
    this.peer = null;
    this.conns = new Map(); // u -> Set<DataConnection> (только проверенные)
    this.pending = new Map(); // u -> DataConnection в процессе открытия
    this.fails = new Map(); // u -> { n, next }
    this.blocked = new Map(); // u -> до какого времени не звоним сами (ключ сменился или подпись неверна)
    this.ready = false;
    this.idRetries = 0;
    this.tries = 0; // неудачные попытки связи с сигнальным сервером подряд
    this.connAt = 0;
    this.stopped = false;
    this.invalid = false;
    this.pinger = setInterval(() => this.heartbeat(), PING_EVERY);
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  start() {
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    if (this.stopped) return;
    const peer = new window.Peer(pid(this.me.username), { debug: 0, config: ICE });
    this.peer = peer;
    this.connAt = Date.now();
    peer.on('open', () => {
      if (peer !== this.peer) return;
      clearTimeout(this.restartTimer); // запоздалый restart не должен убить живой Peer
      this.restartTimer = null;
      this.ready = true;
      this.idRetries = 0;
      this.tries = 0;
      this.fails.clear();
      this.emit('status', 'online');
    });
    peer.on('connection', (c) => this.wire(c, false));
    peer.on('call', (mc) => {
      const u = mc.peer.startsWith(PREFIX) ? mc.peer.slice(PREFIX.length) : null;
      // Звонки принимаем только от того, чью подпись уже проверили по data-каналу.
      if (!u || !this.isOnline(u)) return setTimeout(() => mc.close(), 0);
      this.emit('call', { u, mc });
    });
    // Пропал только сигнальный сервер: Peer жив, data-каналы и звонки идут напрямую — их не трогаем, лишь reconnect().
    peer.on('disconnected', () => {
      if (peer !== this.peer) return; // это наш restart() или stop()
      this.ready = false;
      if (this.invalid) return; // ник не подходит PeerJS — повторять бесполезно, статус 'invalid' не затираем
      this.emit('status', this.downStatus());
      this.reconnectSoon(this.retryIn());
    });
    // Peer уничтожила сама PeerJS (ошибка до первого open) — нужен новый.
    peer.on('close', () => {
      if (peer !== this.peer) return;
      this.ready = false;
      clearTimeout(this.recTimer);
      this.recTimer = null;
      if (!this.invalid) this.restart(this.retryIn());
    });
    peer.on('error', (e) => this.onError(peer, e));
  }

  downStatus() {
    return this.idRetries > 4 ? 'taken' : navigator.onLine === false ? 'offline' : 'reconnecting';
  }

  retryIn() {
    if (this.idRetries) return this.idRetries > 4 ? 30000 : 4000;
    return RECONNECT[Math.min(this.tries, RECONNECT.length - 1)];
  }

  onError(peer, e) {
    if (peer !== this.peer) return;
    switch (e.type) {
      case 'peer-unavailable': {
        const m = /xabar-([a-z0-9_]+)/.exec(e.message || '');
        if (m) this.failed(m[1]);
        return;
      }
      case 'unavailable-id':
        // Часто это наша же прошлая сессия, которую сервер ещё не отпустил: пробуем ещё (пауза — retryIn()).
        this.ready = false;
        this.idRetries++;
        this.emit('status', this.downStatus());
        return;
      case 'invalid-id':
        this.invalid = true;
        this.emit('status', 'invalid');
        return;
      case 'network':
      case 'server-error':
      case 'socket-error':
      case 'socket-closed':
        // Peer здесь не пересоздаём: destroy() закрыл бы все живые соединения и звонки.
        // Сразу после ошибки PeerJS сама делает disconnect() (Peer уже открывался) или destroy(),
        // дальше работают обработчики 'disconnected' (reconnect) и 'close' (новый Peer).
        this.ready = false;
        this.emit('status', this.downStatus());
        return;
      default:
        console.warn('peer error', e.type, e.message);
    }
  }

  reconnectSoon(ms) {
    clearTimeout(this.recTimer);
    this.recTimer = setTimeout(() => {
      this.recTimer = null;
      const p = this.peer;
      if (!p || p.destroyed) return this.restartTimer || this.restart(0);
      if (!p.disconnected) return;
      this.tries++;
      this.connAt = Date.now();
      try {
        p.reconnect();
      } catch {
        this.restart(2000);
      }
    }, ms);
  }

  // Новый Peer — только когда старый уже уничтожен: destroy() рвёт все соединения и звонки.
  restart(ms) {
    if (this.stopped) return;
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      clearTimeout(this.recTimer);
      this.recTimer = null;
      const old = this.peer;
      this.peer = null;
      try {
        old && old.destroy();
      } catch {}
      for (const u of [...this.conns.keys()]) this.drop(u);
      // Неоткрытые соединения умерли со старым Peer, а 'close' у них не бывает — иначе connect() их ждал бы.
      this.pending.clear();
      this.tries++;
      this.start();
    }, ms);
  }

  // Подстраховка из heartbeat: зависшее подключение к серверу рвём (Peer жив), пропущенный повтор планируем.
  watchServer() {
    if (this.stopped || this.invalid || this.restartTimer || this.recTimer) return;
    const p = this.peer;
    if (!p || p.destroyed) return this.restart(0);
    if (p.disconnected) return this.reconnectSoon(0);
    if (!p.open && Date.now() - this.connAt > HANG_MS) {
      try {
        p.disconnect(); // -> 'disconnected' -> reconnect()
      } catch {}
    }
  }

  // Вызывается при возврате приложения на экран и при появлении сети.
  wake() {
    this.fails.clear();
    this.tries = 0;
    if (this.stopped) return;
    if (!this.peer || this.peer.destroyed) return this.restart(0);
    if (this.peer.disconnected) this.reconnectSoon(0);
  }

  stop() {
    this.stopped = true;
    this.ready = false;
    clearInterval(this.pinger);
    clearTimeout(this.restartTimer);
    clearTimeout(this.recTimer);
    const p = this.peer;
    this.peer = null; // обработчики старого Peer не поднимут новый
    try {
      p && p.destroy();
    } catch {}
    this.conns.clear();
    this.pending.clear();
  }

  isOnline(u) {
    const set = this.conns.get(u);
    return !!set && [...set].some((c) => c.open);
  }

  online() {
    return [...this.conns.keys()].filter((u) => this.isOnline(u));
  }

  failed(u) {
    const f = this.fails.get(u) || { n: 0, next: 0 };
    f.n = Math.min(f.n + 1, BACKOFF.length - 1);
    f.next = Date.now() + BACKOFF[f.n] * (0.8 + Math.random() * 0.4);
    this.fails.set(u, f);
    const c = this.pending.get(u);
    if (c && !c.open) {
      this.pending.delete(u);
      try {
        c.close();
      } catch {}
    }
  }

  connect(u, force) {
    // Блок по ключу снимает только «Доверять новому ключу» (force = 'trust'); обычный force
    // (переподключение к серверу, приглашение) обходит лишь бэкофф, иначе блок слетал бы при каждом online.
    if (force === 'trust') this.blocked.delete(u);
    if (!this.ready || !this.peer || u === this.me.username || this.isOnline(u) || this.pending.has(u)) return;
    if (this.blocked.get(u) > Date.now()) return;
    const f = this.fails.get(u);
    if (!force && f && Date.now() < f.next) return;
    const c = this.peer.connect(pid(u), { reliable: true, serialization: 'binary' });
    if (!c) return;
    this.pending.set(u, c);
    this.wire(c, true);
  }

  wire(c, out) {
    const u = c.peer.startsWith(PREFIX) ? c.peer.slice(PREFIX.length) : null;
    if (!u || !USER_RE.test(u) || u === this.me.username) return setTimeout(() => c.close(), 0);
    c.out = out;
    c.ok = false;
    c.buf = [];
    c.rx = Date.now();
    // Не открылось или не прошло проверку подписи за 15 с — закрываем (иначе течёт RTCPeerConnection).
    const t = setTimeout(() => {
      if (c.ok) return;
      if (out && this.pending.get(u) === c) return this.failed(u);
      try {
        c.close();
      } catch {}
    }, OPEN_TIMEOUT);
    c.on('close', () => clearTimeout(t));
    // Рукопожатие: каждая сторона шлёт случайный nonce, другая подписывает его своим ключом.
    c.nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    c.on('open', () => c.send({ t: 'n', n: c.nonce }));
    c.on('data', (d) => {
      c.rx = Date.now();
      if (!d || typeof d !== 'object' || typeof d.t !== 'string') return;
      if (d.t === 'p') return;
      if (d.t === 'n' && typeof d.n === 'string' && d.n.length <= 64 && !c.answered) {
        c.answered = true;
        this.hooks.hello(u, d.n).then((h) => c.open && c.send(h)).catch((e) => console.warn('hello', e));
        return;
      }
      if (c.ok) return this.pass(u, d);
      if (d.t === 'hello' && !c.checking) return this.verify(u, c, d);
      if (c.buf.length < 300) c.buf.push(d); // пришло раньше, чем проверили подпись
    });
    const gone = () => {
      if (this.pending.get(u) === c) this.pending.delete(u);
      const set = this.conns.get(u);
      if (!set || !set.delete(c)) return;
      if (!this.isOnline(u)) this.emit('offline', u);
    };
    c.on('close', gone);
    c.on('error', gone);
  }

  async verify(u, c, d) {
    c.checking = true;
    const verdict = await this.hooks.check(u, d, c.nonce);
    c.checking = false;
    if (!c.open) return;
    if (verdict !== 'ok') {
      if (verdict === 'warn') this.emit('keywarn', u);
      // Без паузы keepConnected открывал бы новое RTCPeerConnection каждые 4 с.
      this.blocked.set(u, Date.now() + KEY_PAUSE);
      this.failed(u);
      // И просим другую сторону не стучаться к нам: наш ключ у неё проходит, сама она не остановится.
      try {
        c.send({ t: 'hold' });
      } catch {}
      return setTimeout(() => c.close(), 300);
    }
    const wasOnline = this.isOnline(u);
    c.ok = true;
    if (this.pending.get(u) === c) this.pending.delete(u);
    this.fails.delete(u);
    if (!this.conns.has(u)) this.conns.set(u, new Set());
    this.conns.get(u).add(c);
    this.emit('data', { u, d });
    if (!wasOnline) this.emit('online', u);
    for (const x of c.buf.splice(0)) this.pass(u, x);
  }

  // Данные проверенного собеседника. «hold» — он не принял наш ключ: не звоним ему сами 10 минут
  // (входящие от него принимаем — после «Доверять» он подключится сам).
  pass(u, d) {
    if (d.t !== 'hold') return this.emit('data', { u, d });
    this.blocked.set(u, Date.now() + KEY_PAUSE);
    this.drop(u);
  }

  drop(u) {
    for (const c of this.conns.get(u) || []) {
      try {
        c.close();
      } catch {}
    }
    this.conns.delete(u);
  }

  heartbeat() {
    this.watchServer();
    const now = Date.now();
    for (const [u, set] of this.conns) {
      for (const c of set) {
        if (!c.open) continue;
        if (now - c.rx > DEAD_AFTER && !document.hidden) {
          try {
            c.close();
          } catch {}
          continue;
        }
        try {
          c.send({ t: 'p' });
        } catch {}
      }
      if (!this.isOnline(u)) this.conns.delete(u);
    }
  }

  // Предпочитаем одно и то же соединение с обеих сторон (инициатор — меньший ник).
  best(u) {
    const set = this.conns.get(u);
    if (!set) return null;
    const open = [...set].filter((c) => c.open && c.ok);
    const mine = this.me.username < u;
    return open.find((c) => c.out === mine) || open[0] || null;
  }

  send(u, obj) {
    const c = this.best(u);
    if (!c) return null;
    try {
      c.send(obj);
      return c;
    } catch (e) {
      console.warn('send', e);
      return null;
    }
  }

  call(u, stream, metadata, sdpTransform) {
    if (!this.ready || !this.peer || this.peer.disconnected) return null;
    return this.peer.call(pid(u), stream, { metadata, sdpTransform }) || null;
  }
}
