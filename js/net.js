// P2P-сеть на WebRTC (PeerJS). Сигнальный сервер — бесплатный облачный 0.peerjs.com,
// сами сообщения, голосовые и звонки идут напрямую между устройствами (шифрование DTLS/SRTP).
export const PREFIX = 'xabar-';
export const pid = (u) => PREFIX + u;
const RETRY_MS = 12000;

export class Net extends EventTarget {
  constructor(me) {
    super();
    this.me = me;
    this.peer = null;
    this.conns = new Map(); // username -> Set<DataConnection>
    this.tries = new Map(); // username -> ts последней попытки
    this.ready = false;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  start() {
    const peer = new window.Peer(pid(this.me.username), { debug: 1 });
    this.peer = peer;
    peer.on('open', () => {
      this.ready = true;
      this.emit('status', 'online');
    });
    peer.on('connection', (c) => this.wire(c));
    peer.on('call', (mc) => this.emit('call', mc));
    peer.on('disconnected', () => {
      this.ready = false;
      this.emit('status', 'reconnecting');
      setTimeout(() => !peer.destroyed && peer.disconnected && peer.reconnect(), 1500);
    });
    peer.on('error', (e) => {
      if (e.type === 'peer-unavailable') {
        const m = /xabar-([a-z0-9_]+)/.exec(e.message || '');
        if (m) this.tries.set(m[1], Date.now());
        return;
      }
      if (e.type === 'unavailable-id') {
        this.emit('taken');
        return;
      }
      if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) {
        this.ready = false;
        this.emit('status', 'offline');
        return;
      }
      console.warn('peer error', e.type, e.message);
    });
    window.addEventListener('online', () => peer.disconnected && peer.reconnect());
  }

  stop() {
    if (this.peer) this.peer.destroy();
    this.conns.clear();
  }

  isOnline(u) {
    const set = this.conns.get(u);
    return !!set && [...set].some((c) => c.open);
  }

  connect(u) {
    if (!this.ready || u === this.me.username || this.isOnline(u)) return;
    const last = this.tries.get(u) || 0;
    if (Date.now() - last < RETRY_MS) return;
    this.tries.set(u, Date.now());
    this.wire(this.peer.connect(pid(u), { reliable: true }));
  }

  wire(c) {
    const u = c.peer.startsWith(PREFIX) ? c.peer.slice(PREFIX.length) : null;
    if (!u) return c.close();
    c.on('open', () => {
      const wasOnline = this.isOnline(u);
      if (!this.conns.has(u)) this.conns.set(u, new Set());
      this.conns.get(u).add(c);
      c.send({ t: 'hello', name: this.me.name, color: this.me.color });
      if (!wasOnline) this.emit('online', u);
    });
    c.on('data', (d) => d && typeof d === 'object' && this.emit('data', { u, d }));
    const gone = () => {
      const set = this.conns.get(u);
      if (!set || !set.delete(c)) return;
      if (!this.isOnline(u)) this.emit('offline', u);
    };
    c.on('close', gone);
    c.on('error', gone);
  }

  send(u, obj) {
    const set = this.conns.get(u);
    if (!set) return false;
    for (const c of set) {
      if (c.open) {
        c.send(obj);
        return true;
      }
    }
    return false;
  }
}
