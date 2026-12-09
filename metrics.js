// Real-time server metrics (rubric: "Server real-time metrics and statistics").
// Counters are bumped by the protocol adapters; once per second we turn them into rates
// and push a snapshot to every open dashboard (see http/dashboard.js).
import { onLog } from '../util/logger.js';

const PROTOCOLS = ['wcp', 'hcp', 'tcp', 'udp'];
const zero = () => Object.fromEntries(PROTOCOLS.map((p) => [p, 0]));

const totals = { msgsIn: zero(), msgsOut: zero(), bytesIn: zero(), bytesOut: zero() };
let lastTotals = structuredClone(totals);
let rates = { msgsIn: zero(), msgsOut: zero(), bytesIn: zero(), bytesOut: zero() };

const rttSamples = [];        // round-trip times reported by clients (ms)
const processingSamples = []; // time from receiving a send to finishing fan-out (ms)
const history = [];           // last 60 seconds of {t, conns, msgsPerSec, bytesPerSec, rtt}
const events = [];            // recent log lines for the dashboard
const startedAt = Date.now();

let sessionsProvider = () => [];
const subscribers = new Set();

function pushBounded(arr, v, max) {
  arr.push(v);
  if (arr.length > max) arr.shift();
}
const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);

onLog((e) => e.area !== 'metrics' && pushBounded(events, e, 80));

export const metrics = {
  setSessionsProvider(fn) {
    sessionsProvider = fn;
  },
  countIn(protocol, bytes) {
    totals.msgsIn[protocol] += 1;
    totals.bytesIn[protocol] += bytes;
  },
  countOut(protocol, bytes) {
    totals.msgsOut[protocol] += 1;
    totals.bytesOut[protocol] += bytes;
  },
  addRtt(ms) {
    if (Number.isFinite(ms) && ms >= 0 && ms < 60000) pushBounded(rttSamples, ms, 200);
  },
  addProcessing(ms) {
    pushBounded(processingSamples, ms, 200);
  },
  subscribe(fn) {
    subscribers.add(fn);
    return () => subscribers.delete(fn);
  },

  snapshot() {
    const sessions = sessionsProvider();
    const byProtocol = zero();
    const users = new Set();
    for (const s of sessions) {
      byProtocol[s.protocol] = (byProtocol[s.protocol] || 0) + 1;
      users.add(s.user.username);
    }
    return {
      now: Date.now(),
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      activeConnections: sessions.length,
      connectionsByProtocol: byProtocol,
      onlineUsers: [...users].sort(),
      sessions: sessions.map((s) => ({
        id: s.id,
        user: s.user.username,
        protocol: s.protocol,
        device: s.device,
        remote: s.remote,
        since: s.connectedAt,
      })),
      rates: {
        msgsInPerSec: sum(rates.msgsIn),
        msgsOutPerSec: sum(rates.msgsOut),
        bytesInPerSec: sum(rates.bytesIn),
        bytesOutPerSec: sum(rates.bytesOut),
        byProtocol: rates,
      },
      totals: {
        msgsIn: sum(totals.msgsIn),
        msgsOut: sum(totals.msgsOut),
        bytesIn: sum(totals.bytesIn),
        bytesOut: sum(totals.bytesOut),
      },
      avgRttMs: avg(rttSamples),
      avgProcessingMs: avg(processingSamples),
      history,
    };
  },
  recentEvents: () => events.slice(-40),
};

// Once a second: compute per-second rates, extend the history, notify dashboards.
setInterval(() => {
  for (const key of Object.keys(totals)) {
    for (const p of PROTOCOLS) rates[key][p] = totals[key][p] - lastTotals[key][p];
  }
  lastTotals = structuredClone(totals);
  const snap = metrics.snapshot();
  pushBounded(
    history,
    {
      t: snap.now,
      conns: snap.activeConnections,
      msgsPerSec: snap.rates.msgsInPerSec + snap.rates.msgsOutPerSec,
      bytesPerSec: snap.rates.bytesInPerSec + snap.rates.bytesOutPerSec,
      rtt: snap.avgRttMs,
    },
    60
  );
  for (const fn of subscribers) fn(snap);
}, 1000).unref();
