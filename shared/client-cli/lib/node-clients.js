// Node.js clients for every protocol the server speaks. Used by the terminal client (chat-cli.js),
// the automated tests (tests/) and the benchmarks (bench/).
//
//   wcp : Protocol A (WebSocket)            hcp : Protocol B (HTTP + SSE)
//   tcp : raw TCP, length-prefixed frames   udp : raw UDP + ReliableChannel (seq/ack/retransmit)
//
// All four expose the same API:
//   const c = createClient(kind, { host, ports, token, cursor, device, onFrame, lossRate })
//   await c.connect()          // resolves with the welcome frame
//   c.send(frame)              // fire and forget (replies arrive through onFrame)
//   c.close()  / c.kill()      // polite close / abrupt drop (no goodbye)
import net from 'node:net';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { encodeFrame, FrameDecoder } from '../../server/src/protocols/frame-codec.js';
import { ReliableChannel } from '../../shared/reliable-udp.js';
import { deriveAccountKeys } from '../../shared/e2e-core.js';

export const DEFAULT_PORTS = { http: 3000, tcp: 5050, udp: 5051 };

// ------------------------------------------------------------------ REST helpers
export async function rest(host, port, method, path, { token, body } = {}) {
  const res = await fetch(`http://${host}:${port}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.msg || `HTTP ${res.status}`), { status: res.status, code: data?.code });
  return data;
}

/** Logs in (or registers) and returns { token, user, keys }. */
export async function account(host, port, username, password, { register = false } = {}) {
  const keys = await deriveAccountKeys(username, password);
  const path = register ? '/api/register' : '/api/login';
  const r = await rest(host, port, 'POST', path, { body: { username, auth: keys.authHex, pubkey: keys.pubB64 } });
  return { token: r.token, user: r.user, keys: { ...keys, username: r.user.username } };
}

export async function loginOrRegister(host, port, username, password) {
  try {
    return await account(host, port, username, password);
  } catch (err) {
    if (err.status !== 401) throw err;
    return account(host, port, username, password, { register: true });
  }
}

// ------------------------------------------------------------------ base
class BaseClient extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = { host: 'localhost', ports: DEFAULT_PORTS, device: 'cli', cursor: 0, ...opts };
    this.welcome = null;
  }
  _frame(f) {
    // Sync cursor = highest message id seen (acks count too on ordered channels, see chat-service).
    const bump = (id) => id > this.opts.cursor && (this.opts.cursor = id);
    if (f.type === 'msg' && !f.m.eph) bump(f.m.id);
    if (f.type === 'sync') f.msgs.forEach((m) => bump(m.id));
    if (f.type === 'ack' && !f.eph && this.kind !== 'hcp') bump(f.id);
    if (f.type === 'sync' && !f.more) this.emit('synced');
    if (f.type === 'welcome') {
      this.welcome = f;
      this.emit('welcome', f);
    }
    this.opts.onFrame?.(f);
    this.emit('frame', f);
  }
  _hello() {
    return { type: 'hello', v: 1, token: this.opts.token, cursor: this.opts.cursor, device: this.opts.device };
  }
  /** Resolves with the welcome frame once the initial sync (missed messages) has arrived too. */
  _waitWelcome(timeout = 5000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${this.kind}: no welcome within ${timeout} ms`)), timeout);
      this.once('welcome', (w) => {
        this.once('synced', () => {
          clearTimeout(t);
          resolve(w);
        });
      });
    });
  }
}

// ------------------------------------------------------------------ Protocol A
class WcpClient extends BaseClient {
  kind = 'wcp';
  connect() {
    const { host, ports } = this.opts;
    this.ws = new WebSocket(`ws://${host}:${ports.http}/wcp`);
    this.ws.on('open', () => this.ws.send(JSON.stringify(this._hello())));
    this.ws.on('message', (d) => this._frame(JSON.parse(d.toString())));
    this.ws.on('close', () => this.emit('close'));
    this.ws.on('error', (e) => this.emit('error', e));
    return this._waitWelcome();
  }
  send(frame) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
  }
  close() {
    this.send({ type: 'bye' });
    this.ws?.close();
  }
  kill() {
    this.ws?._socket?.destroy(); // vanish without a close handshake, like airplane mode
  }
}

// ------------------------------------------------------------------ Protocol B
const HCP_ROUTES = { send: '/hcp/messages', receipt: '/hcp/receipts', ping: '/hcp/ping', signal: '/hcp/signal' };

class HcpClient extends BaseClient {
  kind = 'hcp';
  async connect() {
    const { host, ports, token, cursor, device } = this.opts;
    this.abort = new AbortController();
    this.chain = Promise.resolve();
    const welcome = this._waitWelcome();
    const res = await fetch(`http://${host}:${ports.http}/hcp/stream?token=${encodeURIComponent(token)}&cursor=${cursor}&device=${device}`, {
      signal: this.abort.signal,
    });
    if (!res.ok) throw new Error(`stream HTTP ${res.status}`);
    this._read(res.body).catch(() => this.emit('close'));
    // Protocol B heartbeat: the server only knows we are alive if we POST /hcp/ping regularly.
    this.ping = setInterval(() => this.send({ type: 'ping', t: performance.now() }), 3000);
    return welcome;
  }
  async _read(body) {
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        let event = 'message';
        let data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) event = line.slice(7);
          else if (line.startsWith('data: ')) data += line.slice(6);
        }
        if (!data) continue;
        const obj = JSON.parse(data);
        if (event === 'hb') continue;
        if (event === 'welcome') this.sid = obj.sid;
        if (event === 'msg') this._frame({ type: 'msg', m: obj });
        else if (event === 'sync') this._frame({ type: 'sync', msgs: [], cursor: obj.cursor, more: obj.more });
        else this._frame(obj);
      }
    }
    this.emit('close');
  }
  send(frame) {
    const path = HCP_ROUTES[frame.type];
    if (!path) return;
    const { type, ...body } = frame;
    const { host, ports, token } = this.opts;
    const post = async () => {
      const res = await fetch(`http://${host}:${ports.http}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(this.sid ? { 'X-Session-Id': this.sid } : {}) },
        body: JSON.stringify(body),
      });
      if (res.status !== 204) this._frame(await res.json());
    };
    if (type === 'send') this.chain = this.chain.then(post).catch((e) => this.emit('error', e));
    else post().catch((e) => this.emit('error', e));
  }
  close() {
    clearInterval(this.ping);
    this.abort?.abort();
  }
  kill() {
    clearInterval(this.ping);
    this.abort?.abort();
  }
}

// ------------------------------------------------------------------ raw TCP
class TcpClient extends BaseClient {
  kind = 'tcp';
  connect() {
    const { host, ports } = this.opts;
    this.sock = net.connect(ports.tcp, host);
    this.sock.setNoDelay(true);
    const dec = new FrameDecoder((f) => this._frame(f), (e) => this.emit('error', e));
    this.sock.on('connect', () => this.sock.write(encodeFrame(this._hello())));
    this.lastHeard = Date.now();
    this.sock.on('data', (c) => {
      this.lastHeard = Date.now();
      dec.push(c);
    });
    this.sock.on('close', () => {
      clearInterval(this.ping);
      this.emit('close');
    });
    this.sock.on('error', (e) => this.emit('error', e));
    this.ping = setInterval(() => {
      // TCP does not notice a vanished network quickly by itself: if the server has been silent
      // for 8 s we drop the socket ourselves and let the caller reconnect (with our sync cursor).
      if (Date.now() - this.lastHeard > 8000) return this.sock.destroy();
      this.send({ type: 'ping', t: performance.now() });
    }, 2000);
    return this._waitWelcome();
  }
  send(frame) {
    if (this.sock && !this.sock.destroyed) this.sock.write(encodeFrame(frame));
  }
  close() {
    clearInterval(this.ping);
    this.send({ type: 'bye' });
    this.sock?.end();
  }
  kill() {
    clearInterval(this.ping);
    this.sock?.destroy();
  }
}

// ------------------------------------------------------------------ raw UDP (+ reliability)
class UdpClient extends BaseClient {
  kind = 'udp';
  connect() {
    const { host, ports } = this.opts;
    this.sock = dgram.createSocket('udp4');
    this.sock.on('message', (buf) => {
      this.lastHeard = Date.now();
      let pkt;
      try {
        pkt = JSON.parse(buf.toString());
      } catch {
        return;
      }
      if (pkt.t === 'r') return this._rehello('server asked for a new hello');
      if (pkt.c === this.channel?.connId) this.channel.receive(pkt);
    });
    this.sock.on('error', (e) => this.emit('error', e));
    this._newChannel();
    this.channel.send(this._hello());
    this.timer = setInterval(() => {
      this.channel.tick();
      // No sign of life for 7 s → assume the server lost us (e.g. our Wi-Fi was off) and re-hello.
      if (this.welcome && Date.now() - this.lastHeard > 7000) this._rehello('silence');
    }, 50);
    this.ping = setInterval(() => this.welcome && this.send({ type: 'ping', t: performance.now() }), 2000);
    this.lastHeard = Date.now();
    return this._waitWelcome();
  }
  _newChannel() {
    const { host, ports } = this.opts;
    this.channel = new ReliableChannel({
      connId: crypto.randomBytes(4).toString('hex'),
      lossRate: this.opts.lossRate || 0,
      sendDatagram: (buf) => this.sock.send(buf, ports.udp, host),
      onFrame: (f) => this._frame(f),
    });
  }
  _rehello(reason) {
    this.emit('rehello', reason);
    const old = this.channel;
    this._newChannel();
    this.lastHeard = Date.now();
    this.channel.send(this._hello());
    // Frames that were never acknowledged on the old connection are sent again (the server
    // de-duplicates chat messages by cmid, so this can never create a duplicate).
    for (const f of old.unsentFrames()) if (f.type === 'send') this.channel.send(f);
  }
  send(frame) {
    this.channel.send(frame);
  }
  get stats() {
    return this.channel.stats;
  }
  close() {
    this.send({ type: 'bye' });
    setTimeout(() => this.kill(), 300);
  }
  kill() {
    clearInterval(this.timer);
    clearInterval(this.ping);
    try { this.sock.close(); } catch {}
  }
}

export function createClient(kind, opts) {
  const C = { wcp: WcpClient, hcp: HcpClient, tcp: TcpClient, udp: UdpClient }[kind];
  if (!C) throw new Error(`unknown protocol ${kind}`);
  return new C(opts);
}
