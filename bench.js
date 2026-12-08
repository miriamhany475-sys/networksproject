// In-app performance lab, used for the "Performance evaluation" section of the report.
// Runs on the real phones over the real Wi-Fi, so near/far, protocol A/B, P2P and
// encrypted/plain results can be measured exactly as the demo will run.
//
//   server : phone → server → phone. An "ephemeral" message (relayed, never stored) to yourself;
//            the time until the server's ack arrives = one round trip through the server.
//   peer   : phone A → server → phone B → server → phone A. B's app answers automatically.
//   p2p    : phone A → phone B → phone A over the WebRTC data channel (no server).
import { globalPrefs } from './store.js';

const TIMEOUT_MS = 3000;

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const pick = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  const avg = s.reduce((a, b) => a + b, 0) / (s.length || 1);
  const r = (x) => (x == null ? '–' : Math.round(x * 10) / 10);
  return { min: r(s[0]), avg: r(s.length ? avg : null), p50: r(pick(0.5)), p95: r(pick(0.95)), max: r(s[s.length - 1]) };
}

export class Bench {
  /** ctx: { transport(), sendEph(to, body, x, encrypt) -> cmid, p2p, me } */
  constructor(ctx) {
    this.ctx = ctx;
    this.waiters = new Map(); // key -> resolve
    this.results = globalPrefs.get('bench', []);
  }

  // ---- hooks called by main.js when frames arrive ----
  onAck(cmid) {
    this.waiters.get(`ack:${cmid}`)?.();
  }
  onPong(seq) {
    this.waiters.get(`pong:${seq}`)?.();
  }

  _wait(key) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(key);
        resolve(false);
      }, TIMEOUT_MS);
      this.waiters.set(key, () => {
        clearTimeout(timer);
        this.waiters.delete(key);
        resolve(true);
      });
    });
  }

  async run({ mode, peer, n, size, encrypt, note }, onProgress) {
    const pad = 'x'.repeat(Math.max(1, size));
    const samples = [];
    let lost = 0;
    const proto = mode === 'p2p' ? 'p2p (WebRTC)' : this.ctx.transport().label;

    for (let i = 0; i < n; i++) {
      const seq = `${Date.now().toString(36)}-${i}`;
      const t0 = performance.now();
      let ok;
      if (mode === 'server') {
        const cmid = `bench${seq.replace(/[^a-z0-9]/gi, '')}`;
        const p = this._wait(`ack:${cmid}`);
        this.ctx.sendEph(this.ctx.me, pad, { b: 'self', seq }, encrypt, cmid);
        ok = await p;
      } else if (mode === 'peer') {
        const p = this._wait(`pong:${seq}`);
        this.ctx.sendEph(peer, pad, { b: 'ping', seq }, encrypt);
        ok = await p;
      } else {
        const p = this._wait(`pong:${seq}`);
        if (!this.ctx.p2p.sendRaw(peer, { t: 'bping', seq, t0, pad })) throw new Error('No open P2P link to this friend yet');
        ok = await p;
      }
      if (ok) samples.push(performance.now() - t0);
      else lost++;
      onProgress?.(i + 1, n);
      await new Promise((r) => setTimeout(r, 25));
    }

    const row = { proto, mode, size, enc: encrypt && mode !== 'p2p' ? 'yes' : 'no', note: note || '', n, lost, ...stats(samples), at: new Date().toISOString() };
    this.results.push(row);
    globalPrefs.set('bench', this.results);
    return row;
  }

  clear() {
    this.results = [];
    globalPrefs.set('bench', []);
  }

  markdown() {
    const head = '| protocol | test | bytes | encrypted | note | n | lost | min | avg | p50 | p95 | max |';
    const sep = '|' + '---|'.repeat(12);
    const rows = this.results.map((r) => `| ${r.proto} | ${r.mode} | ${r.size} | ${r.enc} | ${r.note} | ${r.n} | ${r.lost} | ${r.min} | ${r.avg} | ${r.p50} | ${r.p95} | ${r.max} |`);
    return [head, sep, ...rows].join('\n');
  }
}
