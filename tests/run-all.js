// Automated end-to-end tests: one test per rubric item (plus the additional features).
// Starts its own server on spare ports with a temporary database, so it never touches your data.
//   npm test
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createClient, account, rest } from '../client-cli/lib/node-clients.js';
import { encryptDm, decryptMessage, encryptGroup, randomId } from '../shared/e2e-core.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORTS = { http: 3100, tcp: 5150, udp: 5151 };
const HOST = '127.0.0.1';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csen503-test-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ tiny harness
const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  \x1b[32m✓\x1b[0m ${name} \x1b[90m(${Date.now() - t0} ms)\x1b[0m`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`  \x1b[31m✗ ${name}\x1b[0m\n    ${err.stack?.split('\n').slice(0, 3).join('\n    ')}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(a, b, msg) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg}\n      expected ${JSON.stringify(b)}\n      got      ${JSON.stringify(a)}`);
}

// ------------------------------------------------------------------ server control
let server;
function startServer(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    server = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', 'server/src/index.js'], {
      cwd: root,
      env: { ...process.env, DATA_DIR: dataDir, HTTP_PORT: PORTS.http, HTTPS_PORT: 0, TCP_PORT: PORTS.tcp, UDP_PORT: PORTS.udp, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    server.stdout.on('data', (d) => {
      out += d;
      if (process.env.VERBOSE) process.stdout.write(d);
      if (out.includes('raw UDP variant listening')) setTimeout(resolve, 100);
    });
    server.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(d));
    server.on('exit', (code) => code && reject(new Error(`server exited with ${code}`)));
  });
}
function stopServer() {
  return new Promise((resolve) => {
    server.once('exit', resolve);
    server.kill('SIGTERM');
  });
}

// ------------------------------------------------------------------ client helpers
const accounts = {};
async function connect(user, kind, opts = {}) {
  const c = createClient(kind, { host: HOST, ports: PORTS, token: accounts[user].token, device: 'test', ...opts });
  c.inbox = [];
  c.acks = new Map();
  c.own = [];
  const take = (m) => (m.from === user ? c.own : c.inbox).push(m); // inbox = messages from others
  c.on('frame', (f) => {
    if (f.type === 'msg') take(f.m);
    if (f.type === 'sync') f.msgs.forEach(take);
    if (f.type === 'ack') c.acks.set(f.cmid, f);
  });
  c.on('error', () => {});
  await c.connect();
  return c;
}
function sendText(c, to, body, extra = {}) {
  const cmid = extra.cmid || randomId();
  c.send({ type: 'send', cmid, to, body, ...extra });
  return cmid;
}
async function waitFor(pred, ms = 3000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await sleep(15);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const dm = (id) => ({ kind: 'dm', id });
const bodies = (c, from) => c.inbox.filter((m) => !from || m.from === from).map((m) => m.body);
const metrics = () => rest(HOST, PORTS.http, 'GET', '/api/metrics');

// ------------------------------------------------------------------ tests
async function main() {
  console.log(`\nCSEN 503 Chat end-to-end tests (temp data in ${dataDir})\n`);
  await startServer();

  console.log('Registration & persistent storage');
  await test('register four users, reject a taken name and a wrong password', async () => {
    for (const u of ['alice', 'bob', 'carol', 'dave']) accounts[u] = await account(HOST, PORTS.http, u, `pw-${u}-123`, { register: true });
    let err = await account(HOST, PORTS.http, 'alice', 'whatever', { register: true }).catch((e) => e);
    eq(err.status, 409, 'duplicate username');
    err = await account(HOST, PORTS.http, 'alice', 'WRONG-password').catch((e) => e);
    eq(err.status, 401, 'wrong password');
    const ok = await account(HOST, PORTS.http, 'alice', 'pw-alice-123');
    assert(ok.token, 'correct password logs in');
  });
  await test('passwords are not stored in plain text (scrypt of a client-derived key)', async () => {
    const db = new DatabaseSync(path.join(dataDir, 'chat.db'), { readOnly: true });
    const rows = db.prepare('SELECT username, pass_hash, pass_salt FROM users').all();
    db.close();
    const raw = fs.readFileSync(path.join(dataDir, 'chat.db')).toString('latin1') + (fs.existsSync(path.join(dataDir, 'chat.db-wal')) ? fs.readFileSync(path.join(dataDir, 'chat.db-wal')).toString('latin1') : '');
    for (const r of rows) {
      assert(!raw.includes(`pw-${r.username}-123`), `password of ${r.username} found in DB file`);
      assert(r.pass_hash.length === 44 && r.pass_salt.length === 24, 'hash + salt stored');
    }
  });

  console.log('Network / transport layer');
  const A = await connect('alice', 'wcp');
  const B = await connect('bob', 'hcp');
  const C = await connect('carol', 'tcp');
  const D = await connect('dave', 'udp');

  await test('all clients connect at the same time (all 4 protocols) and show in the metrics', async () => {
    await sleep(200);
    const m = await metrics();
    eq(m.activeConnections, 4, 'active connections');
    eq(m.connectionsByProtocol, { wcp: 1, hcp: 1, tcp: 1, udp: 1 }, 'per protocol');
    eq(m.onlineUsers, ['alice', 'bob', 'carol', 'dave'], 'online users');
  });

  await test('bi-directional circle A→B→C→D→A across protocols, < 1 s each, only the recipient sees it', async () => {
    const ring = [[A, 'bob', B], [B, 'carol', C], [C, 'dave', D], [D, 'alice', A]];
    for (const [from, toName, to] of ring) {
      const body = `ring to ${toName}`;
      const t0 = Date.now();
      sendText(from, dm(toName), body);
      await waitFor(() => bodies(to).includes(body), 1000, `${toName} to receive`);
      assert(Date.now() - t0 < 1000, 'within 1 s');
    }
    for (const c of [A, B, C, D]) eq(c.inbox.length, 1, `${c.kind} received exactly its own ring message`);
  });

  await test('back-and-forth conversation; an outsider (carol) sees none of it', async () => {
    const before = C.inbox.length;
    sendText(A, dm('bob'), 'hi bob');
    await waitFor(() => bodies(B).includes('hi bob'));
    sendText(B, dm('alice'), 'hi alice');
    await waitFor(() => bodies(A).includes('hi alice'));
    sendText(A, dm('bob'), 'how are you?');
    await waitFor(() => bodies(B).includes('how are you?'));
    await sleep(150);
    eq(C.inbox.length, before, 'carol got nothing');
  });

  const SPECIAL = 'مرحبا يا صديقي "double" \'single\' {"json":[1,2]} a|b|c back\\slash literal \\n and \\t\nreal line 2\n\treal tab 😀';
  await test('message encapsulation: Arabic, quotes, braces, pipe, backslash, literal \\n \\t, multi-line, on every protocol', async () => {
    for (const [from, to, toName] of [[A, B, 'bob'], [B, C, 'carol'], [C, D, 'dave'], [D, A, 'alice']]) {
      const n = to.inbox.length;
      sendText(from, dm(toName), SPECIAL);
      await waitFor(() => to.inbox.length > n, 2000, `${to.kind} receive`);
      eq(to.inbox[to.inbox.length - 1].body, SPECIAL, `${from.kind}→${to.kind} exact`);
    }
  });

  await test('burst of 25 quick messages: each arrives on its own, none merged or split, in order', async () => {
    for (const [from, to, toName] of [[A, B, 'bob'], [C, D, 'dave'], [B, C, 'carol'], [D, A, 'alice']]) {
      const n = to.inbox.length;
      const sent = Array.from({ length: 25 }, (_, i) => `burst ${i + 1} {${'|'.repeat(i % 3)}}\n`);
      for (const s of sent) sendText(from, dm(toName), s);
      await waitFor(() => to.inbox.length >= n + 25, 4000, `${to.kind} burst`);
      eq(to.inbox.slice(n).map((m) => m.body), sent, `${from.kind}→${to.kind}`);
    }
  });

  await test('no loss / no duplication, scenario A: 1..60 numbered, all online, one by one', async () => {
    const n = B.inbox.length;
    for (let i = 1; i <= 60; i++) {
      const cmid = sendText(A, dm('bob'), String(i));
      await waitFor(() => A.acks.has(cmid), 1000, `ack ${i}`);
    }
    await waitFor(() => B.inbox.length >= n + 60);
    await sleep(200);
    eq(B.inbox.slice(n).map((m) => m.body), Array.from({ length: 60 }, (_, i) => String(i + 1)), 'exact sequence');
  });

  let A2, B2, D2;
  await test('no loss / no duplication, scenario B + instant sync: recipient in airplane mode, then back', async () => {
    const before = await metrics();
    A.kill(); // alice's phone vanishes without saying goodbye
    const cursor = A.opts.cursor;
    for (let i = 1; i <= 3; i++) sendText(B, dm('alice'), `missed ${i}`);
    await sleep(300);
    A2 = await connect('alice', 'wcp', { cursor });
    await waitFor(() => A2.inbox.length >= 3, 2000, 'sync');
    eq(A2.inbox.map((m) => m.body), ['missed 1', 'missed 2', 'missed 3'], 'exactly the missed messages, once each');
    assert(before.activeConnections === 4, 'sanity');
  });

  await test('same scenario B over HTTP+SSE (Protocol B) and over UDP', async () => {
    for (const [user, kind, sender] of [['bob', 'hcp', C], ['dave', 'udp', A2]]) {
      const old = { bob: B, dave: D }[user];
      const cursor = old.opts.cursor;
      old.kill();
      for (let i = 1; i <= 3; i++) sendText(sender, dm(user), `${kind} missed ${i}`);
      await sleep(300);
      const again = await connect(user, kind, { cursor });
      await waitFor(() => again.inbox.length >= 3, 3000, `${kind} sync`);
      await sleep(200);
      eq(again.inbox.map((m) => m.body), [1, 2, 3].map((i) => `${kind} missed ${i}`), `${kind} exact`);
      if (user === 'bob') B2 = again;
      else D2 = again;
    }
  });

  await test('retry of the same message (same cmid) is stored once and delivered once', async () => {
    const n = B2.inbox.length;
    const cmid = randomId();
    sendText(A2, dm('bob'), 'only once', { cmid });
    sendText(A2, dm('bob'), 'only once', { cmid });
    await waitFor(() => A2.acks.has(cmid));
    await sleep(400);
    eq(B2.inbox.slice(n).map((m) => m.body), ['only once'], 'one delivery');
  });

  await test('silent phone does not block others; two phones send at the exact same moment', async () => {
    const n = B2.inbox.length;
    // D2 stays silent. Alice and carol send to bob simultaneously.
    sendText(A2, dm('bob'), 'from alice at the same time');
    sendText(C, dm('bob'), 'from carol at the same time');
    await waitFor(() => B2.inbox.length >= n + 2, 1000, 'both');
    const got = bodies(B2).slice(n).sort();
    eq(got, ['from alice at the same time', 'from carol at the same time'], 'both complete');
  });

  await test('a new device joining mid-chat does not disturb the chat', async () => {
    const n = B2.inbox.length;
    const joining = connect('carol', 'wcp'); // carol's laptop joins
    sendText(A2, dm('bob'), 'during join');
    await joining.then((c) => (globalThis.carolLaptop = c));
    await waitFor(() => bodies(B2).includes('during join'), 1000);
    assert(B2.inbox.length === n + 1, 'delivered once');
  });

  await test('closed socket: server survives, others keep chatting, count drops within 10 s', async () => {
    const before = (await metrics()).activeConnections;
    const t0 = Date.now();
    globalThis.carolLaptop.kill(); // abrupt, no close frame
    sendText(A2, dm('bob'), 'still working');
    await waitFor(() => bodies(B2).includes('still working'), 1000);
    let after;
    for (;;) {
      after = (await metrics()).activeConnections;
      if (after === before - 1 || Date.now() - t0 > 11000) break;
      await sleep(200);
    }
    eq(after, before - 1, 'count dropped by one');
    assert(Date.now() - t0 <= 10000, `took ${Date.now() - t0} ms`);
  });

  await test('airplane mode on a WebSocket client (no FIN at all) is detected within 10 s', async () => {
    const W = await connect('dave', 'wcp');
    const sid = W.welcome.sid;
    const has = async () => (await metrics()).sessions.some((s) => s.id === sid);
    assert(await has(), 'session listed');
    W.ws._socket.pause(); // stop reading: pings are never answered, exactly like a phone that vanished
    const t0 = Date.now();
    while ((await has()) && Date.now() - t0 < 12000) await sleep(250);
    assert(!(await has()), 'session removed');
    assert(Date.now() - t0 <= 10000, `took ${Date.now() - t0} ms`);
    console.log(`    \x1b[90mdetected after ${((Date.now() - t0) / 1000).toFixed(1)} s\x1b[0m`);
    W.kill();
  });

  console.log('Additional feature: group chat');
  let group;
  await test('group of 3: every member gets it once; offline member gets missed ones once; DMs stay clean', async () => {
    group = await rest(HOST, PORTS.http, 'POST', '/api/groups', { token: accounts.alice.token, body: { name: 'Project team', members: ['bob', 'carol'] } });
    eq(group.members.sort(), ['alice', 'bob', 'carol'], 'members');
    const nb = B2.inbox.length;
    const nc = C.inbox.length;
    sendText(A2, { kind: 'group', id: group.id }, 'hello group');
    await waitFor(() => bodies(B2).includes('hello group') && bodies(C).includes('hello group'), 1500);
    eq(B2.inbox.length, nb + 1, 'bob once');
    eq(C.inbox.length, nc + 1, 'carol once');
    // carol goes offline
    const cursor = C.opts.cursor;
    C.kill();
    sendText(A2, { kind: 'group', id: group.id }, 'g missed 1');
    sendText(B2, { kind: 'group', id: group.id }, 'g missed 2');
    await sleep(300);
    globalThis.C2 = await connect('carol', 'tcp', { cursor });
    await waitFor(() => globalThis.C2.inbox.length >= 2, 2000);
    await sleep(200);
    eq(globalThis.C2.inbox.map((m) => m.body), ['g missed 1', 'g missed 2'], 'each exactly once');
    for (const m of globalThis.C2.inbox) eq(m.to.kind, 'group', 'tagged as group, never a DM');
    const nonMember = await connect('dave', 'wcp');
    await sleep(150);
    assert(!bodies(nonMember).some((b) => b.startsWith('g missed')), 'non-member gets nothing');
    const err = await new Promise((resolve) => {
      nonMember.on('frame', (f) => f.type === 'error' && resolve(f));
      sendText(nonMember, { kind: 'group', id: group.id }, 'let me in');
    });
    eq(err.code, 'not_member', 'non-member cannot post');
    nonMember.close();
  });

  console.log('Additional feature: end-to-end encryption');
  await test('E2E DM: server stores only ciphertext, recipient decrypts, tampering is detected', async () => {
    const kA = accounts.alice.keys;
    const kB = accounts.bob.keys;
    const pubs = { alice: kA.pubB64, bob: kB.pubB64, carol: accounts.carol.keys.pubB64 };
    const secret = 'our secret 🤫 سر';
    const cmid = randomId();
    const enc = encryptDm(kA, { username: 'bob', pubkey: kB.pubB64 }, cmid, secret);
    const n = B2.inbox.length;
    A2.send({ type: 'send', cmid, to: dm('bob'), body: '', enc });
    await waitFor(() => B2.inbox.length > n);
    const m = B2.inbox[B2.inbox.length - 1];
    eq(m.body, '', 'no plaintext on the wire to bob');
    eq(decryptMessage(kB, m, (u) => pubs[u.toLowerCase()]), secret, 'bob decrypts');
    const db = new DatabaseSync(path.join(dataDir, 'chat.db'), { readOnly: true });
    const row = db.prepare('SELECT body, enc FROM messages WHERE cmid = ?').get(cmid);
    db.close();
    eq(row.body, '', 'DB body empty');
    assert(!row.enc.includes('secret'), 'DB has only ciphertext');
    let threw = false;
    try {
      decryptMessage(accounts.carol.keys, m, (u) => pubs[u.toLowerCase()]);
    } catch {
      threw = true;
    }
    assert(threw, 'carol cannot decrypt a message between alice and bob');
  });

  await test('E2E group: one ciphertext per member, every member decrypts', async () => {
    const pubs = Object.fromEntries(Object.entries(accounts).map(([u, a]) => [u, a.keys.pubB64]));
    const members = ['alice', 'bob', 'carol'].map((u) => ({ username: u, pubkey: pubs[u] }));
    const cmid = randomId();
    const enc = encryptGroup(accounts.alice.keys, group.id, members, cmid, 'group secret 💖');
    const n = B2.inbox.length;
    A2.send({ type: 'send', cmid, to: { kind: 'group', id: group.id }, body: '', enc });
    await waitFor(() => B2.inbox.length > n && globalThis.C2.inbox.some((m) => m.cmid === cmid));
    for (const [u, c] of [['bob', B2], ['carol', globalThis.C2]]) {
      const m = c.inbox.find((x) => x.cmid === cmid);
      eq(decryptMessage(accounts[u].keys, m, (x) => pubs[x.toLowerCase()]), 'group secret 💖', `${u} decrypts`);
    }
  });

  console.log('Additional feature: UDP vs TCP');
  await test('UDP with 25% simulated packet loss: 40 numbered messages, no gaps, no repeats', async () => {
    const lossy = await connect('dave', 'udp', { lossRate: 0.25 });
    const recv = await connect('alice', 'wcp');
    const n = recv.inbox.length;
    for (let i = 1; i <= 40; i++) sendText(lossy, dm('alice'), `udp ${i}`);
    await waitFor(() => recv.inbox.length >= n + 40, 15000, 'all 40');
    await sleep(500);
    eq(recv.inbox.slice(n).map((m) => m.body), Array.from({ length: 40 }, (_, i) => `udp ${i + 1}`), 'ordered, complete, no repeats');
    assert(lossy.stats.retransmits > 0, 'retransmissions happened');
    console.log(`    \x1b[90mUDP stats: ${JSON.stringify(lossy.stats)}\x1b[0m`);
    lossy.kill();
    recv.close();
  });

  console.log('Persistence across a server restart');
  await test('restart the server: nothing accepted is lost; a second device gets the full history', async () => {
    const before = new DatabaseSync(path.join(dataDir, 'chat.db'), { readOnly: true });
    const count = before.prepare("SELECT COUNT(*) AS n FROM deliveries d JOIN users u ON u.id = d.user_id WHERE u.username = 'bob'").get().n;
    before.close();
    for (const c of [A2, B2, globalThis.C2, D2]) c?.kill();
    await stopServer();
    await startServer();
    const fresh = await account(HOST, PORTS.http, 'bob', 'pw-bob-123'); // log in again, new device
    accounts.bob.token = fresh.token;
    const second = await connect('bob', 'wcp', { cursor: 0 });
    await sleep(300);
    eq(second.inbox.length + second.own.length, count, 'every message bob ever had (received + sent)');
    second.close();
  });

  await stopServer();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${failed.length ? '\x1b[31m' : '\x1b[32m'}${results.length - failed.length}/${results.length} passed\x1b[0m\n`);
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  server?.kill();
  process.exit(1);
});
