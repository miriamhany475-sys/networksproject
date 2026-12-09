#!/usr/bin/env node
// Terminal client, used for the "UDP vs TCP" feature (browsers cannot open raw TCP/UDP sockets).
// It chats with the phones through the same server.
//
//   node client-cli/chat-cli.js --host 192.168.1.20 --transport udp --user mina
//   node client-cli/chat-cli.js --transport tcp --user salma --register
//   node client-cli/chat-cli.js --transport udp --loss 0.2      (simulate 20 % packet loss)
//
// Commands once connected:  /to <user>  /group <name|id>  /users  /groups  /burst <n>
//                           /plain (toggle E2E)  /stats  /help  /quit
import readline from 'node:readline';
import { createClient, account, loginOrRegister, rest, DEFAULT_PORTS } from './lib/node-clients.js';
import { encryptDm, encryptGroup, decryptMessage, randomId } from '../shared/e2e-core.js';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true]);
    return acc;
  }, [])
);
const PINK = (s) => `\x1b[35m${s}\x1b[0m`;
const GREY = (s) => `\x1b[90m${s}\x1b[0m`;
const BOLD = (s) => `\x1b[1m${s}\x1b[0m`;
const host = args.host || 'localhost';
const kindArg = String(args.transport || 'tcp').toLowerCase();
const kind = { ws: 'wcp', websocket: 'wcp', http: 'hcp', sse: 'hcp' }[kindArg] || kindArg;
const ports = { http: Number(args['http-port'] || DEFAULT_PORTS.http), tcp: Number(args['tcp-port'] || DEFAULT_PORTS.tcp), udp: Number(args['udp-port'] || DEFAULT_PORTS.udp) };

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
const ask = (q) => new Promise((r) => rl.question(q, r));

let me, client, target = null, e2eOn = true, quitting = false;
const users = new Map();
const groups = new Map();

function print(line) {
  readline.clearLine(process.stdout, 0);
  readline.cursorTo(process.stdout, 0);
  console.log(line);
  rl.prompt(true);
}

async function refreshDirectory() {
  for (const u of await rest(host, ports.http, 'GET', '/api/users', { token: me.token })) users.set(u.username.toLowerCase(), u);
  for (const g of await rest(host, ports.http, 'GET', '/api/groups', { token: me.token })) groups.set(g.id, g);
}

function text(m) {
  if (!m.enc) return m.body;
  try {
    return `[e2e] ${decryptMessage(me.keys, m, (u) => users.get(u.toLowerCase())?.pubkey)}`;
  } catch {
    return '(encrypted, cannot decrypt)';
  }
}

async function show(m) {
  if (!users.has(m.from.toLowerCase())) await refreshDirectory(); // new user: fetch their public key
  const t = new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const mine = m.from.toLowerCase() === me.user.username.toLowerCase();
  const where = m.to.kind === 'group' ? PINK(`[${m.to.name || 'group ' + m.to.id}] `) : '';
  const who = mine ? GREY(`you → ${m.to.kind === 'dm' ? m.to.id : 'group'}`) : BOLD(m.from);
  print(`${GREY(t)} ${where}${who}: ${text(m)}`);
}

function setPrompt() {
  const t = target ? (target.kind === 'dm' ? `@${target.id}` : `#${groups.get(target.id)?.name || target.id}`) : '(no chat: /to <user>)';
  rl.setPrompt(PINK(`${kind}${e2eOn ? ' [e2e]' : ''} ${t} › `));
  rl.prompt(true);
}

function send(body) {
  if (!target) return print('Pick a chat first: /to <user> or /group <name>');
  const cmid = randomId();
  let enc;
  if (e2eOn) {
    try {
      if (target.kind === 'dm') enc = encryptDm(me.keys, users.get(target.id.toLowerCase()), cmid, body);
      else {
        const g = groups.get(target.id);
        enc = encryptGroup(me.keys, g.id, g.members.map((n) => users.get(n.toLowerCase())), cmid, body);
      }
    } catch {
      enc = undefined; // someone has no key: fall back to plain text
    }
  }
  client.send({ type: 'send', cmid, to: target, body: enc ? '' : body, ...(enc ? { enc } : {}) });
}

async function command(line) {
  const [cmd, ...rest_] = line.trim().split(/\s+/);
  const arg = rest_.join(' ');
  switch (cmd) {
    case '/to': {
      await refreshDirectory();
      const u = users.get(arg.toLowerCase());
      if (!u) return print(`No user called ${arg}`);
      target = { kind: 'dm', id: u.username };
      break;
    }
    case '/group': {
      await refreshDirectory();
      const g = [...groups.values()].find((x) => String(x.id) === arg || x.name.toLowerCase() === arg.toLowerCase());
      if (!g) return print(`No group "${arg}". Your groups: ${[...groups.values()].map((x) => `${x.id}:${x.name}`).join(', ') || 'none'}`);
      target = { kind: 'group', id: g.id };
      break;
    }
    case '/users':
      await refreshDirectory();
      print([...users.values()].map((u) => `${u.username} (${u.online ? 'online' : 'offline'})`).join('   '));
      break;
    case '/groups':
      await refreshDirectory();
      print([...groups.values()].map((g) => `#${g.id} ${g.name} (${g.members.join(', ')})`).join('\n') || 'No groups');
      break;
    case '/plain':
      e2eOn = !e2eOn;
      print(e2eOn ? 'End-to-end encryption ON' : 'End-to-end encryption OFF (plain text)');
      break;
    case '/burst': {
      const n = Math.min(500, Number(arg) || 10);
      for (let i = 1; i <= n; i++) send(String(i));
      print(GREY(`sent 1..${n}`));
      break;
    }
    case '/stats':
      print(kind === 'udp' ? `UDP reliability: ${JSON.stringify(client.stats)}, unacked now: ${client.channel.pending}, RTO ${Math.round(client.channel.rto)} ms` : `${kind}: cursor ${client.opts.cursor}`);
      break;
    case '/quit':
      quitting = true;
      client.close();
      setTimeout(() => process.exit(0), 400);
      return;
    default:
      print('Commands: /to <user>  /group <name|id>  /users  /groups  /burst <n>  /plain  /stats  /quit');
  }
  setPrompt();
}

async function main() {
  console.log(PINK('CSEN 503 Chat · terminal client') + GREY(`  ${host} · ${kind.toUpperCase()}`));
  const username = args.user || (await ask('username: '));
  const password = args.pass || (await ask('password: '));
  me = args.register ? await account(host, ports.http, username, password, { register: true }) : await loginOrRegister(host, ports.http, username, password);
  await refreshDirectory();

  client = createClient(kind, { host, ports, token: me.token, device: 'cli', lossRate: Number(args.loss || 0) });
  client.on('frame', (f) => {
    if (f.type === 'msg' && !f.m.eph) {
      show(f.m).catch(() => {});
      if (f.m.from.toLowerCase() !== me.user.username.toLowerCase()) client.send({ type: 'receipt', ids: [f.m.id] });
    } else if (f.type === 'sync' && f.msgs.length) {
      (async () => {
        for (const m of f.msgs) await show(m);
      })().catch(() => {});
      client.send({ type: 'receipt', ids: f.msgs.map((m) => m.id) });
    } else if (f.type === 'presence') print(GREY(`${f.user} is ${f.online ? 'online' : 'offline'}`));
    else if (f.type === 'user') users.set(f.user.username.toLowerCase(), f.user);
    else if (f.type === 'group') {
      groups.set(f.group.id, f.group);
      print(GREY(`You were added to group "${f.group.name}"`));
    } else if (f.type === 'receipt') print(GREY(`✓✓ delivered to ${f.by}`));
    else if (f.type === 'error') print(`Error: ${f.msg}`);
  });
  client.on('rehello', (why) => print(GREY(`↻ reconnecting over UDP (${why})`)));
  client.on('close', () => {
    if (quitting) return;
    print(GREY('connection closed – reconnecting…'));
    setTimeout(() => client.connect().catch(() => {}), 1000);
  });
  client.on('error', () => {});
  const w = await client.connect();
  print(`${PINK('connected')} as ${BOLD(me.user.username)} · online now: ${w.online.join(', ')}`);
  print(GREY('Type /to <user> to start chatting, /help for commands.'));
  setPrompt();
  rl.on('line', (line) => {
    if (!line.trim()) return rl.prompt();
    if (line.startsWith('/')) command(line).catch((e) => print(`Error: ${e.message}`));
    else {
      send(line);
      rl.prompt();
    }
  });
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exit(1);
});
