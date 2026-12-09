// Client side of PROTOCOL B (HCP/1): HTTP POST requests upstream + Server-Sent Events downstream.
import { Heartbeat } from './heartbeat.js';

const ROUTES = { send: '/hcp/messages', receipt: '/hcp/receipts', ping: '/hcp/ping', signal: '/hcp/signal' };
const EVENT_TYPES = ['welcome', 'msg', 'sync', 'receipt', 'presence', 'group', 'user', 'signal', 'signal-fail', 'error', 'hb'];

export class HcpTransport {
  name = 'hcp';
  label = 'HTTP + SSE';

  constructor(opts) {
    this.opts = opts;
    this.es = null;
    this.online = false;
    this.stopped = false;
    this.attempt = 0;
    this.sid = null;
    this.heartbeat = new Heartbeat({
      sendPing: (t, rtt) => this._post({ type: 'ping', t, rtt }),
      onDead: () => this._drop('no heartbeat reply'),
    });
    this._onOnline = () => this.reconnectNow();
    this._onOffline = () => this._drop('browser went offline');
  }

  start() {
    this.stopped = false;
    window.addEventListener('online', this._onOnline);
    window.addEventListener('offline', this._onOffline);
    this._connect();
  }

  stop() {
    this.stopped = true;
    window.removeEventListener('online', this._onOnline);
    window.removeEventListener('offline', this._onOffline);
    clearTimeout(this.retryTimer);
    this.heartbeat.stop();
    this.es?.close();
    this.es = null;
    this.online = false;
  }

  reconnectNow() {
    if (this.stopped) return;
    if (this.online) {
      this.heartbeat.probe();
      return;
    }
    clearTimeout(this.retryTimer);
    this.attempt = 0;
    this._connect();
  }

  get rtt() {
    return this.heartbeat.lastRtt;
  }

  send(frame) {
    if (!this.online) return false;
    if (frame.type === 'send') {
      // HTTP/1.1 requests on different connections can overtake each other, so chat messages are
      // posted one after another to keep their order (WebSocket gets this for free).
      this.chain = (this.chain || Promise.resolve()).then(() => this._post(frame)).catch(() => this.heartbeat.probe());
    } else {
      this._post(frame).catch(() => this.heartbeat.probe());
    }
    return true;
  }

  /** One HTTP request per upstream frame; the reply (ack/pong/error) comes back in the response. */
  async _post(frame) {
    const path = ROUTES[frame.type];
    if (!path) return;
    const { type, ...body } = frame;
    const res = await fetch(path, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.opts.token}`,
        ...(this.sid ? { 'X-Session-Id': this.sid } : {}),
      },
      body: JSON.stringify(body),
      cache: 'no-store',
    });
    if (res.status === 204) return;
    const reply = await res.json().catch(() => null);
    if (!reply) return;
    if (reply.type === 'pong') {
      this.heartbeat.pong(reply.t);
      return;
    }
    if (reply.type === 'error' && reply.code === 'unauthorized') {
      this.stop();
      this.opts.onStatus('unauthorized');
      return;
    }
    this.opts.onFrame(reply);
  }

  _connect() {
    if (this.stopped) return;
    this.es?.close();
    this.opts.onStatus('connecting');
    const url = `/hcp/stream?token=${encodeURIComponent(this.opts.token)}&cursor=${this.opts.getCursor()}&device=${this.opts.device}`;
    const es = new EventSource(url);
    this.es = es;
    const openTimeout = setTimeout(() => !this.online && this._drop('stream did not open'), 5000);

    for (const type of EVENT_TYPES) {
      es.addEventListener(type, (ev) => {
        let data;
        try {
          data = JSON.parse(ev.data);
        } catch {
          return;
        }
        this.heartbeat.heard();
        if (type === 'hb') return;
        if (type === 'welcome') {
          clearTimeout(openTimeout);
          this.online = true;
          this.attempt = 0;
          this.sid = data.sid;
          this.heartbeat.start(data.heartbeatMs || 3000);
          this.opts.onStatus('online');
          this.opts.onFrame(data);
          return;
        }
        if (type === 'msg') return this.opts.onFrame({ type: 'msg', m: data });
        if (type === 'sync') return this.opts.onFrame({ type: 'sync', msgs: [], cursor: data.cursor, more: data.more });
        this.opts.onFrame(data);
      });
    }
    // We handle reconnection ourselves (with the latest cursor) instead of the browser's auto-retry.
    es.onerror = () => {
      clearTimeout(openTimeout);
      this._drop('stream error');
    };
  }

  _drop(reason) {
    const wasOnline = this.online;
    this.online = false;
    this.heartbeat.stop();
    this.es?.close();
    this.es = null;
    if (this.stopped) return;
    this.opts.onStatus(navigator.onLine === false ? 'offline' : 'connecting', reason);
    const delay = [250, 500, 1000, 1500][this.attempt] ?? 2000;
    this.attempt++;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this._connect(), wasOnline ? 100 : delay);
  }
}
