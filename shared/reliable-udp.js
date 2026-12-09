// Reliability layer for the UDP variant (shared by the server and the CLI client).
//
// UDP gives us datagrams that can be lost, duplicated or reordered. To still get "no loss,
// no duplication" we add a small ARQ (automatic repeat request) scheme:
//
//   data packet : {"t":"d","c":<connection id>,"s":<sequence number>,"f":<frame>}
//   ack packet  : {"t":"a","c":<connection id>,"s":<sequence number being acknowledged>}
//   reset       : {"t":"r"}  (server does not know this connection: say hello again)
//
//   * every data packet gets the next sequence number and is kept until it is acknowledged;
//   * if no ack arrives within the retransmission timeout (RTO) it is sent again, and the RTO
//     doubles each time (exponential back-off, capped) so we do not flood a dead link;
//   * the receiver ALWAYS acks (even duplicates, because the first ack may have been lost) but
//     only hands a sequence number to the application once → retransmissions never duplicate;
//   * RTO adapts to the measured round-trip time (like TCP: srtt + 4·rttvar, min 150 ms);
//   * packets that arrive early are buffered and handed over in sequence order, so the app sees
//     frames in exactly the order they were sent (needed for the sync cursor to be safe);
//   * sliding window: at most `window` packets are in flight; the rest wait in a queue and go out as
//     acks come back (flow control, so a big history sync cannot overflow the receiver's socket buffer).
export class ReliableChannel {
  constructor({ connId, sendDatagram, onFrame, minRto = 150, maxRto = 3000, lossRate = 0, window = 32 }) {
    this.connId = connId;
    this.sendDatagram = sendDatagram;
    this.onFrame = onFrame;
    this.minRto = minRto;
    this.maxRto = maxRto;
    this.lossRate = lossRate; // simulated loss for demos/tests (0 = off)

    this.window = window;
    this.outSeq = 0;
    this.queue = [];          // packets waiting for room in the window
    this.unacked = new Map(); // seq -> { pkt, sentAt, firstSentAt, tries, rto } (in flight)
    this.delivered = 0;       // every seq <= delivered has been handed to the app
    this.ahead = new Map();   // seq -> frame, arrived early, waiting for the gap to be filled

    this.srtt = null;
    this.rttvar = null;
    this.rto = 300;
    this.stats = { sent: 0, retransmits: 0, acksSent: 0, dupsDropped: 0, simulatedDrops: 0 };
  }

  _emit(obj) {
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    if (this.lossRate > 0 && Math.random() < this.lossRate) {
      this.stats.simulatedDrops++;
      return buf; // pretend the network lost it
    }
    this.sendDatagram(buf);
    return buf;
  }

  /** Sends one application frame reliably (queued if the window is full). */
  send(frame) {
    const seq = ++this.outSeq;
    this.queue.push({ t: 'd', c: this.connId, s: seq, f: frame });
    this._pump();
    return seq;
  }

  _pump() {
    while (this.queue.length && this.unacked.size < this.window) {
      const pkt = this.queue.shift();
      const now = Date.now();
      const buf = this._emit(pkt);
      this.unacked.set(pkt.s, { pkt, bytes: buf.length, sentAt: now, firstSentAt: now, tries: 1, rto: this.rto });
      this.stats.sent++;
    }
  }

  /** Feed every received packet of this connection here. */
  receive(pkt) {
    if (pkt.t === 'a') {
      const entry = this.unacked.get(pkt.s);
      if (!entry) return;
      if (entry.tries === 1) this._sampleRtt(Date.now() - entry.firstSentAt); // Karn's rule
      this.unacked.delete(pkt.s);
      this._pump(); // room in the window: send the next queued packets
      return;
    }
    if (pkt.t !== 'd') return;
    this._emit({ t: 'a', c: this.connId, s: pkt.s });
    this.stats.acksSent++;
    if (pkt.s <= this.delivered || this.ahead.has(pkt.s)) {
      this.stats.dupsDropped++;
      return;
    }
    if (pkt.s !== this.delivered + 1) {
      this.ahead.set(pkt.s, pkt.f); // early: hold it until the missing ones arrive
      return;
    }
    this.delivered++;
    this.onFrame(pkt.f);
    while (this.ahead.has(this.delivered + 1)) {
      const f = this.ahead.get(this.delivered + 1);
      this.ahead.delete(this.delivered + 1);
      this.delivered++;
      this.onFrame(f);
    }
  }

  /** Call periodically (every ~50 ms): retransmits anything whose timer expired. */
  tick(now = Date.now()) {
    for (const [, e] of this.unacked) {
      if (now - e.sentAt >= e.rto) {
        this._emit(e.pkt);
        e.sentAt = now;
        e.tries++;
        e.rto = Math.min(e.rto * 2, this.maxRto);
        this.stats.retransmits++;
      }
    }
  }

  _sampleRtt(r) {
    if (this.srtt == null) {
      this.srtt = r;
      this.rttvar = r / 2;
    } else {
      this.rttvar = 0.75 * this.rttvar + 0.25 * Math.abs(this.srtt - r);
      this.srtt = 0.875 * this.srtt + 0.125 * r;
    }
    this.rto = Math.min(this.maxRto, Math.max(this.minRto, this.srtt + 4 * this.rttvar));
  }

  get pending() {
    return this.unacked.size + this.queue.length;
  }

  /** Every frame not yet acknowledged (in flight or queued), oldest first. */
  unsentFrames() {
    return [...this.unacked.values()].map((e) => e.pkt.f).concat(this.queue.map((p) => p.f));
  }
}
