// Performance evaluation (report section "Performance evaluation").
// Starts its own server on spare ports and measures, with real sockets:
//   1. Protocol comparison  – one-way latency + bytes on the wire: WebSocket vs HTTP+SSE vs TCP vs UDP
//   2. Scalability          – group fan-out latency for 1…100 receivers
//   3. Encryption cost      – plain vs end-to-end encrypted (latency, size, CPU)
//   4. UDP vs TCP           – latency and retransmissions under 0 / 10 / 25 % simulated loss
// Sender and receiver run in the same process, so one clock measures one-way latency exactly.
//   npm run bench                      (laptop only, loopback)
//   npm run bench -- --host 192.168.x.x --external   (against a server already running on the LAN)
// Phone/Wi-Fi measurements (near vs far, phone-to-phone, P2P) come from the in-app 📊 Benchmark.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, account, rest } from '../client-cli/lib/node-clients.js';
import { encryptDm, decryptMessage, encryptGroup, randomId } from '../shared/e2e-core.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const external = argv.includes('--external');
const HOST = argv.includes('--host') ? argv[argv.indexOf('--host') + 1] : '127.0.0.1';
const PORTS = external ? { http: 3000, tcp: 5050, udp: 5051 } : { http: 3200, tcp: 5250, udp: 5251 };
const N = Number(process.env.BENCH_N || 200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = Date.now().toString(36).slice(-4);

function stats(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  const r = (x) => Math.round(x * 100) / 100;
  return { n: s.length, min: r(s[0]), avg: r(s.reduce((a, b) => a + b, 0) / s.length), p50: r(q(0.5)), p95: r(q(0.95)), max: r(s[s.length - 1]) };
}

let server;
async function startServer() {
  if (external) return;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csen503-bench-'));
  server = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', 'server/src/index.js'], {
    cwd: root,
    env: { ...process.env, DATA_DIR: dataDir, HTTP_PORT: PORTS.http, HTTPS_PORT: 0, TCP_PORT: PORTS.tcp, UDP_PORT: PORTS.udp },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await new Promise((resolve) => server.stdout.on('data', (d) => String(d).includes('raw UDP variant listening') && resolve()));
}

const users = {};
async function user(name) {
  if (!users[name]) users[name] = await account(HOST, PORTS.http, `${name}_${tag}`, 'bench-password', { register: true });
  return users[name];
}

async function client(name, kind, opts = {}) {
  const u = await user(name);
  const c = createClient(kind, { host: HOST, ports: PORTS, token: u.token, device: 'bench', ...opts });
  c.waiting = new Map();
  c.on('frame', (f) => {
    if (f.type === 'msg') c.waiting.get(f.m.cmid)?.(f.m);
  });
  c.on('error', () => {});
  await c.connect();
  return c;
}

function arrival(c, cmid, timeout = 5000) {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      c.waiting.delete(cmid);
      resolve(null);
    }, timeout);
    c.waiting.set(cmid, (m) => {
      clearTimeout(t);
      c.waiting.delete(cmid);
      resolve(m);
    });
  });
}

/** Sends n messages one at a time and measures send → arrival. */
async function oneWay(sender, receiver, receiverName, { n = N, size = 100, encrypt = false } = {}) {
  const pad = 'x'.repeat(size);
  const lat = [];
  let lost = 0;
  const recvKeys = encrypt ? users[receiverName].keys : null;
  const pubs = encrypt ? { [users[receiverName].user.username.toLowerCase()]: users[receiverName].keys.pubB64 } : null;
  for (let i = 0; i < n; i++) {
    const cmid = randomId();
    const p = arrival(receiver, cmid);
    const t0 = performance.now();
    let frame = { type: 'send', cmid, to: { kind: 'dm', id: users[receiverName].user.username }, body: pad };
    if (encrypt) {
      const enc = encryptDm(sender.keys, { username: users[receiverName].user.username, pubkey: users[receiverName].keys.pubB64 }, cmid, pad);
      frame = { ...frame, body: '', enc };
    }
    sender.send(frame);
    const m = await p;
    if (m && encrypt) {
      pubs[m.from.toLowerCase()] = sender.keys.pubB64;
      decryptMessage(recvKeys, m, (u) => pubs[u.toLowerCase()]);
    }
    if (m) lat.push(performance.now() - t0);
    else lost++;
    await sleep(5);
  }
  return { ...stats(lat), lost };
}

async function wireBytes(fn) {
  const before = await rest(HOST, PORTS.http, 'GET', '/api/metrics');
  await fn();
  await sleep(1100);
  const after = await rest(HOST, PORTS.http, 'GET', '/api/metrics');
  return { in: after.totals.bytesIn - before.totals.bytesIn, out: after.totals.bytesOut - before.totals.bytesOut };
}

async function main() {
  console.log(`Benchmark against ${HOST} (${external ? 'external server' : 'own server'}) · ${os.cpus()[0].model} · Node ${process.version}`);
  await startServer();
  const out = { meta: { date: new Date().toISOString(), host: HOST, cpu: os.cpus()[0].model, platform: `${os.platform()} ${os.release()}`, node: process.version, n: N }, tables: {} };

  // ---------------------------------------------------------------- 1. protocol comparison
  console.log('\n1) Protocol comparison (100-byte messages, 2 clients)');
  const proto = [];
  for (const kind of ['wcp', 'hcp', 'tcp', 'udp']) {
    const s = await client('alice', kind);
    s.keys = users.alice.keys;
    const r = await client('bob', kind);
    await oneWay(s, r, 'bob', { n: 20 }); // warm-up
    let res;
    const bytes = await wireBytes(async () => (res = await oneWay(s, r, 'bob', { n: N })));
    // Burst: N messages back-to-back, time until the last one arrives.
    const cmids = Array.from({ length: N }, () => randomId());
    const all = Promise.all(cmids.map((c) => arrival(r, c, 15000)));
    const t0 = performance.now();
    for (const cmid of cmids) s.send({ type: 'send', cmid, to: { kind: 'dm', id: users.bob.user.username }, body: 'y'.repeat(100) });
    const got = (await all).filter(Boolean).length;
    const burstMs = performance.now() - t0;
    const row = { protocol: { wcp: 'A · WebSocket', hcp: 'B · HTTP+SSE', tcp: 'raw TCP', udp: 'raw UDP (ARQ)' }[kind], ...res, bytesPerMsg: Math.round((bytes.in + bytes.out) / N), burstMsgsPerSec: Math.round((got / burstMs) * 1000), burstDelivered: `${got}/${N}` };
    proto.push(row);
    console.log('  ', JSON.stringify(row));
    s.kill();
    r.kill();
    await sleep(300);
  }
  out.tables.protocols = proto;

  // ---------------------------------------------------------------- 2. scalability
  console.log('\n2) Scalability: group fan-out over WebSocket');
  const scale = [];
  for (const k of [1, 5, 10, 25, 50, 100]) {
    const names = Array.from({ length: k }, (_, i) => `r${i}`);
    const recv = [];
    for (const nm of names) recv.push(await client(nm, 'wcp'));
    const s = await client('alice', 'wcp');
    const g = await rest(HOST, PORTS.http, 'POST', '/api/groups', { token: users.alice.token, body: { name: `scale ${k}`, members: names.map((x) => users[x].user.username) } });
    const lastArrivals = [];
    const allArrivals = [];
    for (let i = 0; i < 40; i++) {
      const cmid = randomId();
      const ps = recv.map((c) => arrival(c, cmid));
      const t0 = performance.now();
      s.send({ type: 'send', cmid, to: { kind: 'group', id: g.id }, body: 'z'.repeat(100) });
      const times = await Promise.all(ps.map((p) => p.then((m) => (m ? performance.now() - t0 : null))));
      const ok = times.filter((t) => t != null);
      allArrivals.push(...ok);
      lastArrivals.push(Math.max(...ok));
      await sleep(10);
    }
    const a = stats(allArrivals);
    const l = stats(lastArrivals);
    const row = { receivers: k, avgMs: a.avg, p95Ms: a.p95, lastReceiverAvgMs: l.avg, lastReceiverP95Ms: l.p95 };
    scale.push(row);
    console.log('  ', JSON.stringify(row));
    recv.forEach((c) => c.kill());
    s.kill();
    await sleep(300);
  }
  out.tables.scalability = scale;

  // ---------------------------------------------------------------- 3. encryption
  console.log('\n3) End-to-end encryption cost (WebSocket)');
  const enc = [];
  {
    const s = await client('alice', 'wcp');
    s.keys = users.alice.keys;
    const r = await client('bob', 'wcp');
    for (const size of [100, 1000]) {
      const plain = await oneWay(s, r, 'bob', { n: N, size });
      const secret = await oneWay(s, r, 'bob', { n: N, size, encrypt: true });
      const env = encryptDm(users.alice.keys, { username: users.bob.user.username, pubkey: users.bob.keys.pubB64 }, 'sizecheck1', 'x'.repeat(size));
      const t0 = performance.now();
      for (let i = 0; i < 1000; i++) encryptDm(users.alice.keys, { username: users.bob.user.username, pubkey: users.bob.keys.pubB64 }, `c${i}xxxxxxx`, 'x'.repeat(size));
      const encUs = ((performance.now() - t0) / 1000) * 1000;
      enc.push({ size, plainAvgMs: plain.avg, plainP95Ms: plain.p95, e2eAvgMs: secret.avg, e2eP95Ms: secret.p95, plainBytes: JSON.stringify({ body: 'x'.repeat(size) }).length, e2eBytes: JSON.stringify({ body: '', enc: env }).length, encryptMicros: Math.round(encUs) });
      console.log('  ', JSON.stringify(enc[enc.length - 1]));
    }
    const members = Array.from({ length: 10 }, (_, i) => ({ username: `m${i}`, pubkey: users.bob.keys.pubB64 }));
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) encryptGroup(users.alice.keys, 1, members, `g${i}xxxxxxx`, 'x'.repeat(100));
    out.groupEncrypt10MembersMicros = Math.round(((performance.now() - t0) / 200) * 1000);
    s.kill();
    r.kill();
  }
  out.tables.encryption = enc;

  // ---------------------------------------------------------------- 4. UDP vs TCP under loss
  console.log('\n4) UDP vs TCP with simulated packet loss');
  const loss = [];
  for (const [kind, rate] of [['tcp', 0], ['udp', 0], ['udp', 0.1], ['udp', 0.25]]) {
    const s = await client('carol', kind, { lossRate: rate });
    s.keys = users.carol.keys;
    const r = await client('dave', kind, { lossRate: rate });
    const res = await oneWay(s, r, 'dave', { n: Math.min(N, 150) });
    const row = { variant: kind.toUpperCase(), loss: `${rate * 100}%`, ...res, retransmits: kind === 'udp' ? s.stats.retransmits + r.stats.retransmits : 'kernel', duplicatesDropped: kind === 'udp' ? s.stats.dupsDropped + r.stats.dupsDropped : 'kernel' };
    loss.push(row);
    console.log('  ', JSON.stringify(row));
    s.kill();
    r.kill();
    await sleep(300);
  }
  out.tables.udpVsTcp = loss;

  // ---------------------------------------------------------------- write results
  const dir = path.join(root, 'bench', 'results');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(out, null, 2));
  const md = (rows) => {
    const keys = Object.keys(rows[0]);
    return [`| ${keys.join(' | ')} |`, `|${keys.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${keys.map((k) => r[k]).join(' | ')} |`)].join('\n');
  };
  const report = `# Benchmark results\n\n${out.meta.date} · ${out.meta.cpu} · ${out.meta.platform} · Node ${out.meta.node} · server ${HOST}\n\n` +
    `## 1. Protocol comparison (one-way latency in ms, ${N} sequential 100-byte messages; burst = ${N} back-to-back)\n\n${md(proto)}\n\n` +
    `## 2. Scalability (group message fan-out over WebSocket, 40 messages per size)\n\n${md(scale)}\n\n` +
    `## 3. End-to-end encryption (WebSocket, ${N} messages per row)\n\n${md(enc)}\n\nGroup encryption for 10 members: ${out.groupEncrypt10MembersMicros} µs per message.\n\n` +
    `## 4. UDP vs TCP under simulated loss\n\n${md(loss)}\n`;
  fs.writeFileSync(path.join(dir, 'latest.md'), report);
  console.log(`\n✅ written bench/results/latest.md and latest.json`);
  server?.kill();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  server?.kill();
  process.exit(1);
});
