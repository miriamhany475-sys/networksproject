// FEATURE: Peer-to-peer (P2P) messaging with WebRTC data channels.
//
//   * Signaling (how the two phones find each other): the phones exchange an SDP offer/answer and
//     ICE candidates (their IP:port options) as {"type":"signal"} frames relayed by the server.
//     The server only forwards these small setup messages and never stores them.
//   * After that, chat messages go directly phone → phone over the data channel
//     (SCTP over DTLS over UDP, encrypted by WebRTC itself). Proof: the server log shows no
//     message lines, and the chat keeps working even if the server is stopped.
//   * Offline peer: unacknowledged messages stay in the sender's local queue and are re-sent
//     when the link comes back; the receiver ignores ids it already has (no duplicates).
//   * Glare avoidance: the user whose name sorts first always makes the offer; the other one
//     just asks for it with {"kind":"p2p-hello"}.
const CONNECT_TIMEOUT_MS = 12000;
const HB_MS = 2000;
const DEAD_MS = 6500;

class PeerLink {
  constructor(mgr, peer) {
    this.mgr = mgr;
    this.peer = peer;
    this.pc = null;
    this.dc = null;
    this.state = 'idle'; // idle | connecting | open | failed
    this.pendingCandidates = [];
    this.lastHeard = 0;
  }

  get initiator() {
    return this.mgr.me.toLowerCase() < this.peer.toLowerCase();
  }

  start() {
    this.teardown(true);
    this._setState('connecting');
    this.connectTimer = setTimeout(() => this.state !== 'open' && this.teardown(false, 'timeout'), CONNECT_TIMEOUT_MS);
    if (this.initiator) {
      const pc = this._createPc();
      this._setupChannel(pc.createDataChannel('chat', { ordered: true }));
      pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .then(() => this.mgr.signal(this.peer, { sdp: pc.localDescription.toJSON() }))
        .catch((err) => this.teardown(false, err.message));
    } else {
      // Ask the initiator to send us an offer.
      this.mgr.signal(this.peer, { kind: 'p2p-hello' });
    }
  }

  _createPc() {
    const pc = new RTCPeerConnection({ iceServers: this.mgr.getIceServers() });
    this.pc = pc;
    pc.onicecandidate = (e) => e.candidate && this.mgr.signal(this.peer, { candidate: e.candidate.toJSON() });
    pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(pc.connectionState)) this.teardown(false, pc.connectionState);
    };
    pc.ondatachannel = (e) => this._setupChannel(e.channel);
    return pc;
  }

  async onSignal(data) {
    try {
      if (data.kind === 'p2p-hello') {
        if (this.initiator) this.start();
        return;
      }
      if (data.kind === 'p2p-bye') {
        this.teardown(false, 'peer left');
        return;
      }
      if (data.sdp) {
        if (data.sdp.type === 'offer') {
          // A fresh offer always means a fresh connection on our side.
          this.teardown(true);
          this._setState('connecting');
          this.connectTimer = setTimeout(() => this.state !== 'open' && this.teardown(false, 'timeout'), CONNECT_TIMEOUT_MS);
          this._createPc();
          await this.pc.setRemoteDescription(data.sdp);
          const answer = await this.pc.createAnswer();
          await this.pc.setLocalDescription(answer);
          this.mgr.signal(this.peer, { sdp: this.pc.localDescription.toJSON() });
        } else if (this.pc) {
          await this.pc.setRemoteDescription(data.sdp);
        }
        for (const c of this.pendingCandidates.splice(0)) await this.pc.addIceCandidate(c).catch(() => {});
      } else if (data.candidate && this.pc) {
        if (this.pc.remoteDescription) await this.pc.addIceCandidate(data.candidate).catch(() => {});
        else this.pendingCandidates.push(data.candidate);
      }
    } catch (err) {
      this.teardown(false, err.message);
    }
  }

  _setupChannel(dc) {
    this.dc = dc;
    dc.onopen = () => {
      clearTimeout(this.connectTimer);
      this.lastHeard = Date.now();
      this._setState('open');
      this.hbTimer = setInterval(() => {
        if (Date.now() - this.lastHeard > DEAD_MS) return this.teardown(false, 'peer silent');
        this.sendRaw({ t: 'hb' });
      }, HB_MS);
      this.mgr.onOpen(this.peer);
    };
    dc.onclose = () => this.teardown(false, 'channel closed');
    dc.onmessage = (ev) => {
      this.lastHeard = Date.now();
      let pkt;
      try {
        pkt = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (pkt.t === 'msg') {
        this.sendRaw({ t: 'ack', id: pkt.m.id });
        this.mgr.onMessage(this.peer, pkt.m);
      } else if (pkt.t === 'ack') {
        this.mgr.onAck(this.peer, pkt.id);
      } else if (pkt.t === 'bping') {
        this.sendRaw({ t: 'bpong', seq: pkt.seq, t0: pkt.t0, pad: pkt.pad });
      } else if (pkt.t === 'bpong') {
        this.mgr.onBenchPong?.(this.peer, pkt);
      }
    };
  }

  sendRaw(obj) {
    if (this.dc?.readyState !== 'open') return false;
    this.dc.send(JSON.stringify(obj));
    return true;
  }

  async route() {
    if (!this.pc) return null;
    const stats = await this.pc.getStats();
    let pair = null;
    stats.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
    });
    if (!pair) stats.forEach((s) => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded' && (pair = s));
    if (!pair) return null;
    const l = stats.get(pair.localCandidateId);
    const r = stats.get(pair.remoteCandidateId);
    const fmt = (c) => (c ? `${c.address || c.ip || '?'}:${c.port} (${c.candidateType})` : '?');
    return { local: fmt(l), remote: fmt(r), rtt: pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null };
  }

  teardown(silent, reason) {
    clearTimeout(this.connectTimer);
    clearInterval(this.hbTimer);
    if (this.dc) {
      this.dc.onclose = null;
      try { this.dc.close(); } catch {}
    }
    if (this.pc) {
      this.pc.onconnectionstatechange = null;
      try { this.pc.close(); } catch {}
    }
    this.dc = null;
    this.pc = null;
    this.pendingCandidates = [];
    if (!silent) this._setState(reason === 'timeout' ? 'failed' : 'idle', reason);
  }

  _setState(s, reason) {
    this.state = s;
    this.mgr.onState(this.peer, s, reason);
  }
}

export class P2PManager {
  /**
   * opts: { me, signal(peer, data), onMessage(peer, m), onAck(peer, id), onOpen(peer),
   *         onState(peer, state, reason), isOnline(peer), getIceServers() }
   */
  constructor(opts) {
    Object.assign(this, opts);
    this.links = new Map();
    this.wanted = new Set();
    this.retryTimer = setInterval(() => this._retry(), 4000);
  }

  link(peer) {
    let l = this.links.get(peer);
    if (!l) this.links.set(peer, (l = new PeerLink(this, peer)));
    return l;
  }

  /** Keep a direct link to this peer (P2P mode on, or messages waiting). */
  want(peer) {
    this.wanted.add(peer);
    const l = this.link(peer);
    if ((l.state === 'idle' || l.state === 'failed') && this.isOnline(peer)) l.start();
  }

  unwant(peer) {
    this.wanted.delete(peer);
  }

  stateOf(peer) {
    return this.links.get(peer)?.state || 'idle';
  }

  sendMessage(peer, m) {
    return this.link(peer).sendRaw({ t: 'msg', m });
  }

  sendRaw(peer, obj) {
    return this.link(peer).sendRaw(obj);
  }

  handleSignal(from, data) {
    this.link(from).onSignal(data);
  }

  route(peer) {
    return this.links.get(peer)?.route() ?? Promise.resolve(null);
  }

  _retry() {
    for (const peer of this.wanted) {
      const l = this.link(peer);
      if ((l.state === 'idle' || l.state === 'failed') && this.isOnline(peer)) l.start();
    }
  }

  closeAll() {
    clearInterval(this.retryTimer);
    for (const [peer, l] of this.links) {
      if (l.state === 'open') this.signal(peer, { kind: 'p2p-bye' });
      l.teardown(true);
    }
    this.links.clear();
  }
}

/** Chrome hides LAN IPs behind random .local names unless the page has microphone permission. */
export async function unlockLocalNetwork() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Needs the https:// address (secure page)');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  stream.getTracks().forEach((t) => t.stop());
}
