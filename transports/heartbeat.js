// Client heartbeat shared by both transports.
// A phone in airplane mode does not get a "connection closed" event right away, so we ping the
// server every few seconds; if nothing at all is heard for ~2.5 intervals the link is declared
// dead and the transport reconnects. The ping also measures round-trip time (RTT), which is
// reported to the server in the next ping for the "average latency" metric.
export class Heartbeat {
  constructor({ sendPing, onDead }) {
    this.sendPing = sendPing;
    this.onDead = onDead;
    this.lastRtt = null;
    this.lastHeard = 0;
    this.timer = null;
    this.probeTimer = null;
  }

  start(intervalMs) {
    this.stop();
    this.intervalMs = intervalMs;
    this.lastHeard = performance.now();
    this.timer = setInterval(() => this._tick(), intervalMs);
    this._ping();
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.probeTimer);
    this.timer = null;
  }

  heard() {
    this.lastHeard = performance.now();
  }

  pong(t) {
    this.heard();
    if (typeof t === 'number') this.lastRtt = Math.round((performance.now() - t) * 10) / 10;
  }

  /** Ping right now and give up quickly if there is no answer (used after the phone wakes up). */
  probe() {
    const before = this.lastHeard;
    this._ping();
    clearTimeout(this.probeTimer);
    this.probeTimer = setTimeout(() => {
      if (this.timer && this.lastHeard === before) this.onDead();
    }, 2500);
  }

  _ping() {
    Promise.resolve(this.sendPing(performance.now(), this.lastRtt)).catch(() => {});
  }

  _tick() {
    if (performance.now() - this.lastHeard > this.intervalMs * 2.5) {
      this.onDead();
      return;
    }
    this._ping();
  }
}
