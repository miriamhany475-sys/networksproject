// CSEN 503 Chat web client: application controller.
// Owns the state, reacts to frames from the active transport (Protocol A or B), keeps the
// outbox / sync cursor, and calls the renderers.
import { api, ApiError } from './api.js';
import * as e2e from '/vendor/e2e.js';
import { WsTransport } from './transports/ws-transport.js';
import { HcpTransport } from './transports/hcp-transport.js';
import { UserStore, session, globalPrefs } from './store.js';
import { P2PManager, unlockLocalNetwork } from './p2p.js';
import { Bench } from './bench.js';
import { $, $$, toast, openSheet, closeSheets } from './dom.js';
import { hydrateIcons } from './icons.js';
import * as R from './render.js';

const RESEND_AFTER_MS = 5000; // re-send an unacknowledged message after this long (server de-duplicates)

// ------------------------------------------------------------------ state
const S = {
  me: null,            // { username, token, priv: Uint8Array, pubB64 }
  store: null,         // UserStore (localStorage)
  transport: null,     // WsTransport | HcpTransport
  status: 'offline',
  users: new Map(),    // lowercase username -> { username, pubkey, online }
  groups: new Map(),   // id -> { id, name, members: [username] }
  active: null,        // open conversation key: "dm:<user>" or "g:<id>"
  unread: {},
  index: new Map(),    // "<from>:<cmid>" -> message object (de-duplication)
  byId: new Map(),     // server id -> message object (receipts)
  pendingReceipts: new Set(),
  forceScroll: false,
};

const lc = (s) => String(s).toLowerCase();
const keyOf = (m) => `${lc(m.from)}:${m.cmid}`;

function convKeyOf(m) {
  if (m.to.kind === 'group') return `g:${m.to.id}`;
  const peer = lc(m.from) === lc(S.me.username) ? m.to.id : m.from;
  return `dm:${lc(peer)}`;
}

const app = {
  S,
  convTitle(ck) {
    if (ck.startsWith('g:')) return S.groups.get(Number(ck.slice(2)))?.name || 'Group';
    return S.users.get(ck.slice(3))?.username || ck.slice(3);
  },
  lastMessage(ck) {
    const list = S.store.convs[ck];
    return list?.[list.length - 1];
  },
  isOnline: (name) => Boolean(S.users.get(lc(name))?.online),
  e2eOn: (ck) => !S.store.prefs.e2eOff.includes(ck),
  p2pOn: (ck) => S.store.prefs.p2pOn.includes(ck),
  displayText(m) {
    if (!m.enc) return m.body;
    if (m.text != null) return m.text;
    try {
      m.text = e2e.decryptMessage({ priv: S.me.priv, username: S.me.username }, m, lookupPub);
    } catch {
      return 'Encrypted message (cannot be decrypted on this device)';
    }
    return m.text;
  },
  openConv,
};

function lookupPub(name) {
  const pub = S.users.get(lc(name))?.pubkey;
  if (!pub) {
    refreshDirectory();
    throw new Error(`no public key for ${name}`);
  }
  return pub;
}

// ------------------------------------------------------------------ rendering (batched)
let renderQueued = { lists: false, chat: false, header: false };
function schedule(parts) {
  const first = !renderQueued.lists && !renderQueued.chat && !renderQueued.header;
  Object.assign(renderQueued, parts);
  if (!first) return;
  requestAnimationFrame(() => {
    const q = renderQueued;
    renderQueued = { lists: false, chat: false, header: false };
    if (q.lists) R.renderLists(app);
    if (q.header) R.renderChatHeader(app);
    if (q.chat) R.renderMessages(app);
  });
}

// ------------------------------------------------------------------ messages
function indexMessage(m) {
  S.index.set(keyOf(m), m);
  if (m.id && !m.p2p) S.byId.set(m.id, m);
}

function rebuildIndex() {
  S.index.clear();
  S.byId.clear();
  for (const list of Object.values(S.store.convs)) list.forEach(indexMessage);
}

/** Adds or merges a message. Same sender + same cmid = same message (no duplicates). */
function upsert(m, { notify = false } = {}) {
  const ck = convKeyOf(m);
  const existing = S.index.get(keyOf(m));
  const mine = lc(m.from) === lc(S.me.username);
  if (existing) {
    if (m.id && !existing.id) existing.id = m.id;
    if (m.ts && m.id) existing.ts = m.ts;
    if (m.via) existing.via = m.via;
    if (mine && existing.status !== 'delivered') existing.status = m.rcpt ? 'delivered' : existing.status === 'pending' ? 'sent' : existing.status || 'sent';
    indexMessage(existing);
    schedule({ chat: S.active === ck, lists: true });
    return false;
  }
  const msg = { ...m };
  if (mine && !msg.status) msg.status = msg.rcpt ? 'delivered' : 'sent';
  const list = (S.store.convs[ck] ||= []);
  // Keep the list ordered by time (usually this is just an append).
  let i = list.length;
  while (i > 0 && (list[i - 1].ts || 0) > (msg.ts || 0)) i--;
  list.splice(i, 0, msg);
  indexMessage(msg);
  if (!mine && notify && (S.active !== ck || document.hidden)) {
    S.unread[ck] = (S.unread[ck] || 0) + 1;
    navigator.vibrate?.(25);
  }
  schedule({ chat: S.active === ck, lists: true });
  return true;
}

/** Handles a message that came from the server (live push or sync). */
function receiveServerMessage(m, notify) {
  if (m.id > S.store.cursor) S.store.cursor = m.id; // advance sync cursor
  if (S.groups.size && m.to.kind === 'group' && !S.groups.has(m.to.id)) refreshDirectory();
  upsert(m, { notify });
  if (lc(m.from) !== lc(S.me.username)) {
    S.pendingReceipts.add(m.id);
  } else {
    // Our own message came back from the server (other device / sync): it is safely stored.
    const i = S.store.outbox.findIndex((e) => e.frame.cmid === m.cmid);
    if (i >= 0) S.store.outbox.splice(i, 1);
  }
}

let receiptTimer;
function flushReceiptsSoon() {
  clearTimeout(receiptTimer);
  receiptTimer = setTimeout(() => {
    if (!S.pendingReceipts.size || !S.transport?.online) return;
    const ids = [...S.pendingReceipts];
    if (S.transport.send({ type: 'receipt', ids })) S.pendingReceipts.clear();
  }, 200);
}

// ------------------------------------------------------------------ outbox (no message loss)
function flushOutbox(force = false) {
  if (!S.transport?.online) return;
  const now = Date.now();
  for (const entry of S.store.outbox) {
    if (force || now - (entry.lastTry || 0) > RESEND_AFTER_MS) {
      if (S.transport.send(entry.frame)) entry.lastTry = now;
    }
  }
  S.store.saveSoon();
}
setInterval(() => flushOutbox(false), 1500);

function onAck(frame) {
  bench?.onAck(frame.cmid);
  if (frame.eph) return;
  const idx = S.store.outbox.findIndex((e) => e.frame.cmid === frame.cmid);
  if (idx >= 0) S.store.outbox.splice(idx, 1);
  const m = S.index.get(`${lc(S.me.username)}:${frame.cmid}`);
  // On an ordered channel (WebSocket) everything older than this ack has already arrived,
  // so the cursor can move past our own message. (HTTP+SSE echoes it on the stream instead.)
  if (S.transport.name === 'wcp' && frame.id > S.store.cursor) S.store.cursor = frame.id;
  if (m) {
    m.id = frame.id;
    m.ts = frame.ts;
    if (m.status !== 'delivered') m.status = 'sent';
    indexMessage(m);
    schedule({ chat: true, lists: true });
  }
  S.store.saveSoon();
}

function onSendError(frame) {
  const idx = S.store.outbox.findIndex((e) => e.frame.cmid === frame.cmid);
  if (idx >= 0) S.store.outbox.splice(idx, 1);
  const m = S.index.get(`${lc(S.me.username)}:${frame.cmid}`);
  if (m) m.status = 'failed';
  toast(`Not sent: ${frame.msg}`);
  schedule({ chat: true });
  S.store.saveSoon();
}

// ------------------------------------------------------------------ sending
function currentTarget() {
  const ck = S.active;
  if (ck.startsWith('g:')) return { kind: 'group', id: Number(ck.slice(2)) };
  return { kind: 'dm', id: S.users.get(ck.slice(3))?.username || ck.slice(3) };
}

function encryptFor(to, cmid, text) {
  const keys = { priv: S.me.priv, username: S.me.username };
  if (to.kind === 'dm') {
    const peer = S.users.get(lc(to.id));
    if (!peer?.pubkey) throw new Error(`${to.id} has no encryption key yet`);
    return e2e.encryptDm(keys, peer, cmid, text);
  }
  const g = S.groups.get(to.id);
  const members = g.members.map((n) => S.users.get(lc(n)));
  if (members.some((u) => !u?.pubkey)) throw new Error('A group member has no encryption key yet');
  return e2e.encryptGroup(keys, to.id, members, cmid, text);
}

function sendText(text) {
  if (!text.trim()) return;
  const ck = S.active;
  const to = currentTarget();
  const cmid = e2e.randomId();

  if (to.kind === 'dm' && app.p2pOn(ck)) return sendP2P(to.id, cmid, text);

  let body = text;
  let enc;
  if (app.e2eOn(ck)) {
    try {
      enc = encryptFor(to, cmid, text);
      body = '';
    } catch (err) {
      toast(`${err.message}. Sent without end-to-end encryption.`);
    }
  }
  const frame = { type: 'send', cmid, to, body, ...(enc ? { enc } : {}) };
  upsert({ cmid, from: S.me.username, to, body, enc, text: enc ? text : undefined, ts: Date.now(), status: 'pending' });
  S.store.outbox.push({ frame, lastTry: 0 });
  S.forceScroll = true;
  S.store.saveSoon();
  flushOutbox();
}

/** Ephemeral (relayed, never stored) message used by the benchmark. */
function sendEph(toUser, text, x, encrypt, cmid = e2e.randomId()) {
  const to = { kind: 'dm', id: toUser };
  let body = text;
  let enc;
  if (encrypt) {
    enc = lc(toUser) === lc(S.me.username) ? e2e.encryptDm({ priv: S.me.priv, username: S.me.username }, { username: S.me.username, pubkey: S.me.pubB64 }, cmid, text) : encryptFor(to, cmid, text);
    body = '';
  }
  S.transport.send({ type: 'send', eph: true, cmid, to, body, x, ...(enc ? { enc } : {}) });
  return cmid;
}

function onEphemeral(m) {
  if (m.x?.b === 'ping' && $('#auto-respond').checked) {
    let text = m.body;
    if (m.enc) text = app.displayText(m); // measure decryption on the receiving phone too
    sendEph(m.from, text, { b: 'pong', seq: m.x.seq }, Boolean(m.enc));
  } else if (m.x?.b === 'pong') {
    if (m.enc) app.displayText(m);
    bench?.onPong(m.x.seq);
  }
}

// ------------------------------------------------------------------ P2P
let p2p = null;
function p2pPeerKey(name) {
  return lc(name);
}

function sendP2P(peer, cmid, text) {
  const m = { id: `p2p-${cmid}`, cmid, from: S.me.username, to: { kind: 'dm', id: peer }, body: text, ts: Date.now(), p2p: true, status: 'pending' };
  upsert(m);
  const k = p2pPeerKey(peer);
  (S.store.p2pOut[k] ||= []).push(m);
  S.store.saveSoon();
  S.forceScroll = true;
  if (!p2p.sendMessage(peer, wireP2P(m))) {
    p2p.want(peer);
    if (!app.isOnline(peer)) toast(`${peer} is offline. The message will be delivered directly when they are back.`);
  }
}

const wireP2P = (m) => ({ id: m.id, cmid: m.cmid, from: m.from, to: m.to, body: m.body, ts: m.ts });

function setupP2P() {
  p2p = new P2PManager({
    me: S.me.username,
    signal: (peer, data) => S.transport.send({ type: 'signal', to: peer, data }),
    isOnline: (peer) => app.isOnline(peer),
    getIceServers: () => ($('#use-stun').checked ? [{ urls: 'stun:stun.l.google.com:19302' }] : []),
    onOpen(peer) {
      for (const m of S.store.p2pOut[p2pPeerKey(peer)] || []) p2p.sendMessage(peer, wireP2P(m));
      updateP2PBanner();
    },
    onMessage(peer, m) {
      if (lc(m.from) !== lc(peer)) return; // a peer can only send as itself
      upsert({ ...m, from: peer, p2p: true, status: 'received' }, { notify: true });
      S.store.saveSoon();
    },
    onAck(peer, id) {
      const k = p2pPeerKey(peer);
      S.store.p2pOut[k] = (S.store.p2pOut[k] || []).filter((m) => m.id !== id);
      for (const list of Object.values(S.store.convs)) {
        const m = list.find((x) => x.id === id);
        if (m) m.status = 'delivered';
      }
      S.store.saveSoon();
      schedule({ chat: true });
    },
    onBenchPong: (peer, pkt) => bench?.onPong(pkt.seq),
    onState: () => updateP2PBanner(),
  });
  // Keep links for chats in P2P mode and for peers with undelivered P2P messages.
  for (const ck of S.store.prefs.p2pOn) p2p.want(S.users.get(ck.slice(3))?.username || ck.slice(3));
  for (const [k, list] of Object.entries(S.store.p2pOut)) if (list.length) p2p.want(S.users.get(k)?.username || k);
}

async function updateP2PBanner() {
  const ck = S.active;
  if (!ck || ck.startsWith('g:') || !app.p2pOn(ck)) return R.renderP2PBanner(app, null);
  const peer = S.users.get(ck.slice(3))?.username || ck.slice(3);
  const st = p2p.stateOf(peer);
  if (st === 'open') {
    const r = await p2p.route(peer);
    R.renderP2PBanner(app, `Direct link open${r ? `: you ${r.local} ⇄ ${peer} ${r.remote}` : ''}. Messages in this chat do not pass through the server.`);
  } else if (st === 'connecting') {
    R.renderP2PBanner(app, `Connecting directly to ${peer}… (the server only relays the setup messages)`);
  } else {
    const waiting = (S.store.p2pOut[lc(peer)] || []).length;
    R.renderP2PBanner(app, `No direct link yet${app.isOnline(peer) ? ', retrying' : `: ${peer} is offline`}.${waiting ? ` ${waiting} message(s) waiting on this phone.` : ''}`);
  }
}

// ------------------------------------------------------------------ frames from the server
function onFrame(f) {
  switch (f.type) {
    case 'welcome':
      for (const u of S.users.values()) u.online = false;
      for (const name of f.online || []) {
        const u = S.users.get(lc(name));
        if (u) u.online = true;
      }
      refreshDirectory();
      flushOutbox(true);
      flushReceiptsSoon();
      schedule({ lists: true, header: true });
      break;
    case 'msg':
      if (f.m.eph) onEphemeral(f.m);
      else receiveServerMessage(f.m, true);
      flushReceiptsSoon();
      S.store.saveSoon();
      break;
    case 'sync':
      for (const m of f.msgs) receiveServerMessage(m, true);
      if (f.cursor > S.store.cursor) S.store.cursor = f.cursor;
      flushReceiptsSoon();
      S.store.saveSoon();
      break;
    case 'ack':
      onAck(f);
      break;
    case 'receipt':
      for (const id of f.ids) {
        const m = S.byId.get(id);
        if (m) m.status = 'delivered';
      }
      schedule({ chat: true });
      S.store.saveSoon();
      break;
    case 'presence': {
      const u = S.users.get(lc(f.user));
      if (u) u.online = f.online;
      else refreshDirectory();
      if (f.online && p2p?.wanted.has(f.user)) p2p.want(f.user);
      schedule({ lists: true, header: true });
      updateP2PBanner();
      break;
    }
    case 'user':
      S.users.set(lc(f.user.username), { ...S.users.get(lc(f.user.username)), ...f.user });
      schedule({ lists: true });
      break;
    case 'group':
      S.groups.set(f.group.id, f.group);
      schedule({ lists: true, header: true });
      break;
    case 'signal':
      p2p?.handleSignal(f.from, f.data);
      break;
    case 'error':
      if (f.cmid) onSendError(f);
      else toast(f.msg);
      break;
  }
}

function onStatus(status) {
  if (status === 'unauthorized') {
    toast('Your session expired. Please log in again.');
    return logout();
  }
  S.status = status;
  R.renderConnPill(app);
  if (status === 'online') flushOutbox(true);
}

// ------------------------------------------------------------------ directory (users & groups)
let dirTimer;
function refreshDirectory() {
  clearTimeout(dirTimer);
  dirTimer = setTimeout(async () => {
    try {
      const [users, groups] = await Promise.all([api.users(S.me.token), api.groups(S.me.token)]);
      S.users = new Map(users.map((u) => [lc(u.username), u]));
      S.groups = new Map(groups.map((g) => [g.id, g]));
      globalPrefs.set(`dir:${lc(S.me.username)}`, { users, groups });
      schedule({ lists: true, header: true, chat: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) logout();
    }
  }, 150);
}

// ------------------------------------------------------------------ transport
function makeTransport(name) {
  const opts = { token: S.me.token, device: 'web', getCursor: () => S.store.cursor, onFrame, onStatus };
  return name === 'hcp' ? new HcpTransport(opts) : new WsTransport(opts);
}

function switchProtocol(name) {
  if (S.transport?.name === name) return;
  globalPrefs.set('protocol', name);
  S.transport?.stop();
  S.transport = makeTransport(name);
  S.transport.start();
  R.renderMe(app);
  R.renderSettings(app);
  toast(name === 'wcp' ? 'Switched to Protocol A (WebSocket)' : 'Switched to Protocol B (HTTP + SSE)');
}

// ------------------------------------------------------------------ conversations
function openConv(ck, { push = true } = {}) {
  S.active = ck;
  S.unread[ck] = 0;
  S.forceScroll = true;
  $('#app-view').classList.add('show-chat');
  if (push && matchMedia('(max-width: 800px)').matches) history.pushState({ ck }, '');
  if (ck.startsWith('dm:') && app.p2pOn(ck)) p2p.want(S.users.get(ck.slice(3))?.username || ck.slice(3));
  schedule({ lists: true, header: true, chat: true });
  updateP2PBanner();
  if (!matchMedia('(pointer: coarse)').matches) setTimeout(() => $('#input').focus(), 50);
}

function closeConv() {
  S.active = null;
  $('#app-view').classList.remove('show-chat');
  schedule({ lists: true, header: true, chat: true });
}

// ------------------------------------------------------------------ login / session
let bench = null;

async function enterApp(sess) {
  S.me = { username: sess.username, token: sess.token, priv: e2e.fromB64(sess.privB64), pubB64: sess.pubB64 };
  S.store = new UserStore(sess.username);
  rebuildIndex();
  const cached = globalPrefs.get(`dir:${lc(sess.username)}`, { users: [], groups: [] });
  S.users = new Map(cached.users.map((u) => [lc(u.username), { ...u, online: false }]));
  S.groups = new Map(cached.groups.map((g) => [g.id, g]));

  $('#auth-view').classList.add('hidden');
  $('#app-view').classList.remove('hidden');

  S.transport = makeTransport(globalPrefs.get('protocol', 'wcp'));
  setupP2P();
  bench = new Bench({ transport: () => S.transport, sendEph, p2p, me: S.me.username });
  app.bench = bench;
  R.renderMe(app);
  R.renderConnPill(app);
  schedule({ lists: true, header: true });
  refreshDirectory();
  S.transport.start();
}

async function logout() {
  const token = S.me?.token;
  S.transport?.stop();
  p2p?.closeAll();
  S.store?.saveNow();
  session.clear();
  if (token) api.logout(token);
  location.reload();
}

async function doAuth(mode) {
  const username = $('#auth-user').value.trim();
  const password = $('#auth-pass').value;
  const msg = $('#auth-msg');
  const buttons = $$('#auth-form button');
  buttons.forEach((b) => (b.disabled = true));
  try {
    msg.textContent = 'Deriving keys…';
    const keys = await e2e.deriveAccountKeys(username, password);
    msg.textContent = mode === 'register' ? 'Creating account…' : 'Logging in…';
    const res = mode === 'register' ? await api.register(username, keys.authHex, keys.pubB64) : await api.login(username, keys.authHex, keys.pubB64);
    if (res.user.pubkey && res.user.pubkey !== keys.pubB64) toast('Your stored key differs, so older encrypted messages may not open.');
    const sess = { username: res.user.username, token: res.token, privB64: e2e.toB64(keys.priv), pubB64: keys.pubB64 };
    session.save(sess);
    msg.textContent = '';
    await enterApp(sess);
  } catch (err) {
    msg.textContent = err instanceof ApiError ? err.message : `Could not reach the server (${err.message})`;
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

// ------------------------------------------------------------------ wiring
function wireUi() {
  let authMode = 'login';
  $$('#auth-form button[type=submit]').forEach((b) => b.addEventListener('click', () => (authMode = b.dataset.mode)));
  $('#auth-form').addEventListener('submit', (e) => {
    e.preventDefault();
    doAuth(authMode);
  });
  const proto = globalPrefs.get('protocol', 'wcp');
  $$('#auth-proto button').forEach((b) => {
    b.classList.toggle('on', b.dataset.proto === proto);
    b.addEventListener('click', () => {
      globalPrefs.set('protocol', b.dataset.proto);
      $$('#auth-proto button').forEach((x) => x.classList.toggle('on', x === b));
    });
  });

  // composer: Enter sends on computers; on phones Enter is a new line and the send button sends.
  const input = $('#input');
  const grow = () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(140, input.scrollHeight)}px`;
  };
  input.addEventListener('input', grow);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) {
      e.preventDefault();
      $('#composer').requestSubmit();
    }
  });
  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = input.value;
    if (!text.trim()) return;
    sendText(text);
    input.value = '';
    grow();
    input.focus();
  });

  $('#back').addEventListener('click', () => (history.state?.ck ? history.back() : closeConv()));
  window.addEventListener('popstate', () => S.active && closeConv());

  $('#toggle-e2e').addEventListener('click', () => {
    const list = S.store.prefs.e2eOff;
    const i = list.indexOf(S.active);
    if (i >= 0) list.splice(i, 1);
    else list.push(S.active);
    S.store.saveSoon();
    toast(app.e2eOn(S.active) ? 'End-to-end encryption on for this chat' : 'End-to-end encryption off for this chat');
    schedule({ header: true });
  });
  $('#toggle-p2p').addEventListener('click', () => {
    const list = S.store.prefs.p2pOn;
    const ck = S.active;
    const peer = S.users.get(ck.slice(3))?.username || ck.slice(3);
    const i = list.indexOf(ck);
    if (i >= 0) {
      list.splice(i, 1);
      if (!(S.store.p2pOut[lc(peer)] || []).length) p2p.unwant(peer);
    } else {
      list.push(ck);
      p2p.want(peer);
    }
    S.store.saveSoon();
    toast(app.p2pOn(ck) ? 'P2P on: messages go directly phone-to-phone' : 'P2P off: messages go through the server');
    schedule({ header: true });
    updateP2PBanner();
  });

  // settings
  const openSettings = () => {
    R.renderSettings(app);
    openSheet('#settings');
  };
  $('#open-settings').addEventListener('click', openSettings);
  $('#me-avatar-btn').addEventListener('click', openSettings);

  // chat list search and filter chips (All / Unread / Groups)
  $('#search').addEventListener('input', (e) => {
    S.query = e.target.value;
    schedule({ lists: true });
  });
  $$('#filters button').forEach((b) =>
    b.addEventListener('click', () => {
      S.filter = b.dataset.filter;
      $$('#filters button').forEach((x) => x.classList.toggle('on', x === b));
      schedule({ lists: true });
    })
  );
  $$('input[name=proto]').forEach((r) => r.addEventListener('change', () => r.checked && switchProtocol(r.value)));
  $('#use-stun').checked = globalPrefs.get('stun', false);
  $('#use-stun').addEventListener('change', (e) => globalPrefs.set('stun', e.target.checked));
  $('#lan-unlock').addEventListener('click', async () => {
    try {
      await unlockLocalNetwork();
      toast('Local network unlocked for P2P');
    } catch (err) {
      toast(`Could not unlock: ${err.message}`);
    }
  });
  $('#logout').addEventListener('click', logout);
  $('#clear-cache').addEventListener('click', () => {
    S.store.clear();
    rebuildIndex();
    S.transport.stop();
    S.transport = makeTransport(S.transport.name);
    S.transport.start();
    schedule({ lists: true, chat: true });
    toast('Cache cleared. Downloading the full history again.');
  });
  $$('[data-close]').forEach((b) => b.addEventListener('click', closeSheets));
  $$('.sheet').forEach((s) => s.addEventListener('click', (e) => e.target === s && closeSheets()));
  setInterval(() => !$('#settings').classList.contains('hidden') && R.renderSettings(app), 1000);

  // groups
  $('#new-group').addEventListener('click', () => {
    R.renderGroupPicker(app);
    openSheet('#group-sheet');
  });
  $('#group-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('#group-name').value.trim();
    const members = $$('#group-members input:checked').map((i) => i.value);
    if (members.length < 1) return toast('Pick at least one member');
    try {
      const g = await api.createGroup(S.me.token, name, members);
      S.groups.set(g.id, g);
      closeSheets();
      $('#group-name').value = '';
      openConv(`g:${g.id}`);
    } catch (err) {
      toast(err.message);
    }
  });

  // benchmark
  $('#open-bench').addEventListener('click', () => {
    closeSheets();
    R.renderBench(app);
    openSheet('#bench');
  });
  $('#bench-run').addEventListener('click', async () => {
    const btn = $('#bench-run');
    const status = $('#bench-status');
    const opts = {
      mode: $('#bench-mode').value,
      peer: $('#bench-peer').value,
      n: Math.max(5, Math.min(500, Number($('#bench-n').value) || 30)),
      size: Math.max(1, Math.min(3500, Number($('#bench-size').value) || 100)),
      encrypt: $('#bench-enc').checked,
      note: $('#bench-note').value.trim(),
    };
    if (opts.mode !== 'server' && !opts.peer) return toast('Pick the other phone first');
    if (opts.mode === 'p2p') p2p.want(opts.peer);
    btn.disabled = true;
    status.textContent = 'Starting…';
    try {
      const row = await bench.run(opts, (i, n) => (status.textContent = `Running… ${i}/${n}`));
      status.textContent = `Done: avg ${row.avg} ms, p95 ${row.p95} ms, lost ${row.lost}`;
    } catch (err) {
      status.textContent = `Error: ${err.message}`;
    } finally {
      btn.disabled = false;
      R.renderBench(app);
    }
  });
  $('#bench-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(bench.markdown());
      toast('Copied');
    } catch {
      prompt('Copy the table:', bench.markdown());
    }
  });
  $('#bench-clear').addEventListener('click', () => {
    bench.clear();
    R.renderBench(app);
  });

  // When the phone wakes up or the tab comes back, check the link at once.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.transport) {
      S.transport.reconnectNow();
      if (S.active) S.unread[S.active] = 0;
      schedule({ lists: true });
    } else {
      S.store?.saveNow();
    }
  });
  window.addEventListener('pagehide', () => S.store?.saveNow());
}

// ------------------------------------------------------------------ boot
hydrateIcons();
wireUi();
const saved = session.load();
if (saved?.token && saved.privB64) {
  enterApp(saved);
} else {
  $('#auth-view').classList.remove('hidden');
}
