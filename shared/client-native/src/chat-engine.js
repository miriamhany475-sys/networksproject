// Chat logic for the native app (no UI here). Same rules as the web app:
// outbox until acked (no loss), merge by sender+cmid (no duplicates), cursor-based sync,
// delivery receipts, end-to-end encryption with the shared e2e-core module.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { WcpClient } from './wcp-client';
import * as e2e from '../../shared/e2e-core.js';

const lc = (s) => String(s).toLowerCase();
const keyOf = (m) => `${lc(m.from)}:${m.cmid}`;

export async function api(server, method, path, { token, body } = {}) {
  const res = await fetch(`http://${server}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(data?.msg || `HTTP ${res.status}`), { status: res.status });
  return data;
}

export async function authenticate(server, username, password, mode) {
  const keys = await e2e.deriveAccountKeys(username, password);
  const r = await api(server, 'POST', mode === 'register' ? '/api/register' : '/api/login', {
    body: { username, auth: keys.authHex, pubkey: keys.pubB64 },
  });
  return { server, username: r.user.username, token: r.token, privB64: e2e.toB64(keys.priv), pubB64: keys.pubB64 };
}

export const sessionStore = {
  load: async () => JSON.parse((await AsyncStorage.getItem('csen503chat:session')) || 'null'),
  save: (s) => AsyncStorage.setItem('csen503chat:session', JSON.stringify(s)),
  clear: () => AsyncStorage.removeItem('csen503chat:session'),
  lastServer: async () => (await AsyncStorage.getItem('csen503chat:server')) || '',
  setLastServer: (s) => AsyncStorage.setItem('csen503chat:server', s),
};

export class ChatEngine {
  constructor(session) {
    this.session = session;
    this.me = { username: session.username, priv: e2e.fromB64(session.privB64), pubB64: session.pubB64 };
    this.users = new Map();
    this.groups = new Map();
    this.convs = {};
    this.outbox = [];
    this.cursor = 0;
    this.e2eOff = [];
    this.unread = {};
    this.status = 'connecting';
    this.index = new Map();
    this.byId = new Map();
    this.listeners = new Set();
    this.receipts = new Set();
    this.storeKey = `csen503chat:${lc(session.username)}:state`;
  }

  // ---------------- lifecycle
  async start() {
    try {
      const saved = JSON.parse((await AsyncStorage.getItem(this.storeKey)) || 'null');
      if (saved) Object.assign(this, { convs: saved.convs || {}, outbox: saved.outbox || [], cursor: saved.cursor || 0, e2eOff: saved.e2eOff || [] });
    } catch {}
    for (const list of Object.values(this.convs)) list.forEach((m) => this._index(m));
    this.transport = new WcpClient({
      server: this.session.server,
      token: this.session.token,
      getCursor: () => this.cursor,
      onFrame: (f) => this._onFrame(f),
      onStatus: (s) => {
        this.status = s;
        if (s === 'online') this.flush(true);
        this._emit();
      },
    });
    this.transport.start();
    this.refreshDirectory();
    this.resendTimer = setInterval(() => this.flush(false), 1500);
  }

  stop() {
    clearInterval(this.resendTimer);
    this.transport?.stop();
    this.saveNow();
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  _emit() {
    if (this.emitQueued) return;
    this.emitQueued = true;
    setTimeout(() => {
      this.emitQueued = false;
      this.version = (this.version || 0) + 1;
      for (const fn of this.listeners) fn(this.version);
    }, 16);
  }

  saveSoon() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), 300);
  }

  saveNow() {
    const strip = (m) => {
      const { text, ...rest } = m;
      return m.enc ? rest : m;
    };
    const convs = Object.fromEntries(Object.entries(this.convs).map(([k, l]) => [k, l.slice(-500).map(strip)]));
    AsyncStorage.setItem(this.storeKey, JSON.stringify({ convs, outbox: this.outbox, cursor: this.cursor, e2eOff: this.e2eOff })).catch(() => {});
  }

  async refreshDirectory() {
    try {
      const [users, groups] = await Promise.all([
        api(this.session.server, 'GET', '/api/users', { token: this.session.token }),
        api(this.session.server, 'GET', '/api/groups', { token: this.session.token }),
      ]);
      this.users = new Map(users.map((u) => [lc(u.username), u]));
      this.groups = new Map(groups.map((g) => [g.id, g]));
      this._emit();
    } catch {}
  }

  // ---------------- helpers for the UI
  convKeyOf(m) {
    if (m.to.kind === 'group') return `g:${m.to.id}`;
    const peer = lc(m.from) === lc(this.me.username) ? m.to.id : m.from;
    return `dm:${lc(peer)}`;
  }
  title(ck) {
    return ck.startsWith('g:') ? this.groups.get(Number(ck.slice(2)))?.name || 'Group' : this.users.get(ck.slice(3))?.username || ck.slice(3);
  }
  last(ck) {
    const l = this.convs[ck];
    return l?.[l.length - 1];
  }
  e2eOn(ck) {
    return !this.e2eOff.includes(ck);
  }
  toggleE2e(ck) {
    const i = this.e2eOff.indexOf(ck);
    if (i >= 0) this.e2eOff.splice(i, 1);
    else this.e2eOff.push(ck);
    this.saveSoon();
    this._emit();
  }
  markRead(ck) {
    this.unread[ck] = 0;
    this._emit();
  }
  text(m) {
    if (!m.enc) return m.body;
    if (m.text != null) return m.text;
    try {
      m.text = e2e.decryptMessage({ priv: this.me.priv, username: this.me.username }, m, (u) => {
        const pub = this.users.get(lc(u))?.pubkey;
        if (!pub) throw new Error('no key');
        return pub;
      });
      return m.text;
    } catch {
      return '🔐 encrypted (cannot decrypt)';
    }
  }

  // ---------------- messages
  _index(m) {
    this.index.set(keyOf(m), m);
    if (m.id) this.byId.set(m.id, m);
  }

  _upsert(m, notify) {
    const ck = this.convKeyOf(m);
    const mine = lc(m.from) === lc(this.me.username);
    const ex = this.index.get(keyOf(m));
    if (ex) {
      if (m.id) ex.id = m.id;
      if (m.id && m.ts) ex.ts = m.ts;
      if (mine && ex.status !== 'delivered') ex.status = m.rcpt ? 'delivered' : 'sent';
      this._index(ex);
      return;
    }
    const msg = { ...m };
    if (mine && !msg.status) msg.status = msg.rcpt ? 'delivered' : 'sent';
    const list = (this.convs[ck] ||= []);
    let i = list.length;
    while (i > 0 && (list[i - 1].ts || 0) > (msg.ts || 0)) i--;
    list.splice(i, 0, msg);
    this._index(msg);
    if (!mine && notify && this.activeConv !== ck) this.unread[ck] = (this.unread[ck] || 0) + 1;
  }

  _receive(m) {
    if (m.id > this.cursor) this.cursor = m.id;
    if (!this.users.has(lc(m.from))) this.refreshDirectory();
    this._upsert(m, true);
    if (lc(m.from) !== lc(this.me.username)) this.receipts.add(m.id);
    else this.outbox = this.outbox.filter((e) => e.frame.cmid !== m.cmid);
  }

  _onFrame(f) {
    switch (f.type) {
      case 'welcome':
        for (const u of this.users.values()) u.online = (f.online || []).includes(u.username);
        this.refreshDirectory();
        break;
      case 'msg':
        if (!f.m.eph) this._receive(f.m);
        else if (f.m.x?.b === 'ping') this.transport.send({ type: 'send', eph: true, cmid: e2e.randomId(), to: { kind: 'dm', id: f.m.from }, body: f.m.body || 'x', x: { b: 'pong', seq: f.m.x.seq } });
        break;
      case 'sync':
        f.msgs.forEach((m) => this._receive(m));
        if (f.cursor > this.cursor) this.cursor = f.cursor;
        break;
      case 'ack': {
        if (f.eph) return;
        if (f.id > this.cursor) this.cursor = f.id; // WebSocket is ordered: safe to advance
        this.outbox = this.outbox.filter((e) => e.frame.cmid !== f.cmid);
        const m = this.index.get(`${lc(this.me.username)}:${f.cmid}`);
        if (m) {
          m.id = f.id;
          m.ts = f.ts;
          if (m.status !== 'delivered') m.status = 'sent';
          this._index(m);
        }
        break;
      }
      case 'receipt':
        for (const id of f.ids) {
          const m = this.byId.get(id);
          if (m) m.status = 'delivered';
        }
        break;
      case 'presence': {
        const u = this.users.get(lc(f.user));
        if (u) u.online = f.online;
        else this.refreshDirectory();
        break;
      }
      case 'user':
        this.users.set(lc(f.user.username), { ...this.users.get(lc(f.user.username)), ...f.user });
        break;
      case 'group':
        this.groups.set(f.group.id, f.group);
        break;
      case 'error':
        if (f.cmid) {
          this.outbox = this.outbox.filter((e) => e.frame.cmid !== f.cmid);
          const m = this.index.get(`${lc(this.me.username)}:${f.cmid}`);
          if (m) m.status = 'failed';
        }
        break;
    }
    if (this.receipts.size && this.transport.send({ type: 'receipt', ids: [...this.receipts] })) this.receipts.clear();
    this.saveSoon();
    this._emit();
  }

  flush(force) {
    if (!this.transport?.online) return;
    const now = Date.now();
    for (const e of this.outbox) {
      if (force || now - (e.lastTry || 0) > 5000) {
        if (this.transport.send(e.frame)) e.lastTry = now;
      }
    }
  }

  sendText(ck, text) {
    if (!text.trim()) return;
    const cmid = e2e.randomId();
    const to = ck.startsWith('g:') ? { kind: 'group', id: Number(ck.slice(2)) } : { kind: 'dm', id: this.title(ck) };
    let enc;
    if (this.e2eOn(ck)) {
      try {
        const keys = { priv: this.me.priv, username: this.me.username };
        if (to.kind === 'dm') enc = e2e.encryptDm(keys, this.users.get(lc(to.id)), cmid, text);
        else enc = e2e.encryptGroup(keys, to.id, this.groups.get(to.id).members.map((n) => this.users.get(lc(n))), cmid, text);
      } catch {
        enc = undefined;
      }
    }
    const frame = { type: 'send', cmid, to, body: enc ? '' : text, ...(enc ? { enc } : {}) };
    this._upsert({ cmid, from: this.me.username, to, body: frame.body, enc, text: enc ? text : undefined, ts: Date.now(), status: 'pending' });
    this.outbox.push({ frame, lastTry: 0 });
    this.flush(false);
    this.saveSoon();
    this._emit();
  }

  async createGroup(name, members) {
    const g = await api(this.session.server, 'POST', '/api/groups', { token: this.session.token, body: { name, members } });
    this.groups.set(g.id, g);
    this._emit();
    return g;
  }
}
