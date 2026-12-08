// Client side of PROTOCOL A (WCP/1 over WebSocket).
// One persistent full-duplex connection. Every frame is one JSON object in one WebSocket text frame.
import { Heartbeat } from './heartbeat.js';

export class WsTransport {
  name = 'wcp';
  label = 'WebSocket';

  /**
   * opts: { token, device, getCursor(), onFrame(frame), onStatus(status, detail) }
   * status: 'connecting' | 'online' | 'offline'
   */
  constructor(opts) {
    this.opts = opts;
    this.ws = null;
    this.online = false;
    this.stopped = false;
    this.attempt = 0;
    this.sid = null;
    this.heartbeat = new Heartbeat({
      sendPing: (t, rtt) => this._raw({ type: 'ping', t, rtt }),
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
    if (this.ws) {
      this._raw({ type: 'bye' });
      this.ws.onclose = null;
      this.ws.close();
    }
    this.ws = null;
    this.online = false;
  }

  /** Called when the phone regains network, or the page becomes visible again. */
  reconnectNow() {
    if (this.stopped) return;
    if (this.online) {
      this.heartbeat.probe(); // verify the existing socket is really alive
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
    return this.online && this._raw(frame);
  }

  _raw(frame) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  _connect() {
    if (this.stopped) return;
    if (this.ws) {
      this.ws.onclose = null;
      try { this.ws.close(); } catch {}
    }
    this.opts.onStatus('connecting');
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${location.host}/wcp`);
    this.ws = ws;
    const openTimeout = setTimeout(() => ws.readyState !== WebSocket.OPEN && ws.close(), 4000);

    ws.onopen = () => {
      clearTimeout(openTimeout);
      ws.send(JSON.stringify({ type: 'hello', v: 1, token: this.opts.token, cursor: this.opts.getCursor(), device: this.opts.device }));
    };
    ws.onmessage = (ev) => {
      let frame;
      try {
        frame = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.heartbeat.heard();
      if (frame.type === 'welcome') {
        this.online = true;
        this.attempt = 0;
        this.sid = frame.sid;
        this.heartbeat.start(frame.heartbeatMs || 3000);
        this.opts.onStatus('online');
      }
      if (frame.type === 'pong') {
        this.heartbeat.pong(frame.t);
        return;
      }
      if (frame.type === 'error' && frame.code === 'unauthorized') {
        this.stop();
        this.opts.onStatus('unauthorized');
        return;
      }
      this.opts.onFrame(frame);
    };
    ws.onclose = () => {
      clearTimeout(openTimeout);
      this._drop('socket closed');
    };
    ws.onerror = () => {};
  }

  _drop(reason) {
    const wasOnline = this.online;
    this.online = false;
    this.heartbeat.stop();
    if (this.ws) {
      this.ws.onclose = null;
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    if (this.stopped) return;
    this.opts.onStatus(navigator.onLine === false ? 'offline' : 'connecting', reason);
    // Quick retries first (demo-friendly), then every 2 s.
    const delay = [250, 500, 1000, 1500][this.attempt] ?? 2000;
    this.attempt++;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this._connect(), wasOnline ? 100 : delay);
  }
}
