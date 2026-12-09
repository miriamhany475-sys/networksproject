// Protocol A (WCP/1 over WebSocket) for React Native, same frames as the web app.
// Native-specific part: when the app goes to the background the OS may freeze JavaScript and
// kill the socket, so on returning to the foreground we immediately check the link and reconnect.
import { AppState } from 'react-native';

export class WcpClient {
  constructor({ server, token, getCursor, onFrame, onStatus }) {
    Object.assign(this, { server, token, getCursor, onFrame, onStatus });
    this.ws = null;
    this.online = false;
    this.stopped = false;
    this.attempt = 0;
    this.lastHeard = 0;
    this.rtt = null;
  }

  start() {
    this.stopped = false;
    this.appSub = AppState.addEventListener('change', (s) => {
      if (s === 'active') this.reconnectNow();
    });
    this._connect();
  }

  stop() {
    this.stopped = true;
    this.appSub?.remove();
    clearTimeout(this.retryTimer);
    clearInterval(this.hbTimer);
    if (this.ws) {
      this._raw({ type: 'bye' });
      this.ws.onclose = null;
      this.ws.close();
    }
    this.ws = null;
    this.online = false;
  }

  reconnectNow() {
    if (this.stopped) return;
    if (this.online) {
      // After the app was in the background the socket may be dead without knowing it.
      const before = this.lastHeard;
      this._ping();
      setTimeout(() => this.online && this.lastHeard === before && this._drop('no answer after resume'), 2500);
      return;
    }
    clearTimeout(this.retryTimer);
    this.attempt = 0;
    this._connect();
  }

  send(frame) {
    return this.online && this._raw(frame);
  }

  _raw(frame) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  _ping() {
    this._raw({ type: 'ping', t: Date.now(), rtt: this.rtt });
  }

  _connect() {
    if (this.stopped) return;
    if (this.ws) {
      this.ws.onclose = null;
      try { this.ws.close(); } catch {}
    }
    this.onStatus('connecting');
    const ws = new WebSocket(`ws://${this.server}/wcp`);
    this.ws = ws;
    const openTimer = setTimeout(() => ws.readyState !== 1 && ws.close(), 4000);
    ws.onopen = () => {
      clearTimeout(openTimer);
      ws.send(JSON.stringify({ type: 'hello', v: 1, token: this.token, cursor: this.getCursor(), device: 'native' }));
    };
    ws.onmessage = (ev) => {
      let f;
      try {
        f = JSON.parse(ev.data);
      } catch {
        return;
      }
      this.lastHeard = Date.now();
      if (f.type === 'welcome') {
        this.online = true;
        this.attempt = 0;
        const every = f.heartbeatMs || 2000;
        clearInterval(this.hbTimer);
        this.hbTimer = setInterval(() => {
          if (Date.now() - this.lastHeard > every * 2.5) return this._drop('heartbeat timeout');
          this._ping();
        }, every);
        this.onStatus('online');
      }
      if (f.type === 'pong') {
        this.rtt = Date.now() - f.t;
        return;
      }
      if (f.type === 'error' && f.code === 'unauthorized') {
        this.stop();
        this.onStatus('unauthorized');
        return;
      }
      this.onFrame(f);
    };
    ws.onclose = () => {
      clearTimeout(openTimer);
      this._drop('closed');
    };
    ws.onerror = () => {};
  }

  _drop() {
    const was = this.online;
    this.online = false;
    clearInterval(this.hbTimer);
    if (this.ws) {
      this.ws.onclose = null;
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    if (this.stopped) return;
    this.onStatus('connecting');
    const delay = [250, 500, 1000, 1500][this.attempt++] ?? 2000;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this._connect(), was ? 100 : delay);
  }
}
