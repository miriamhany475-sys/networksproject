// Local cache on the phone (localStorage), so a reload or a short offline period loses nothing:
//   * cursor  : highest server message id this device has seen → sent in hello for sync
//   * convs   : messages per conversation (server messages + P2P messages + pending ones)
//   * outbox  : messages typed while offline / not yet acknowledged → re-sent until acked
//   * p2pOut  : P2P messages not yet acknowledged by the other phone
const PREFIX = 'csen503chat:v1:';
const MAX_PER_CONV = 1000;

function read(key, fallback) {
  try {
    const v = localStorage.getItem(PREFIX + key);
    return v == null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}
function write(key, value) {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* storage full or blocked (private mode): the server still has everything */
  }
}

export const globalPrefs = {
  get: (k, d) => read(`pref:${k}`, d),
  set: (k, v) => write(`pref:${k}`, v),
};

export const session = {
  load: () => read('session', null),
  save: (s) => write('session', s),
  clear: () => {
    try { localStorage.removeItem(PREFIX + 'session'); } catch {}
  },
};

export class UserStore {
  constructor(username) {
    this.ns = `u:${username.toLowerCase()}:`;
    this.cursor = read(this.ns + 'cursor', 0);
    this.convs = read(this.ns + 'convs', {});        // convKey -> [message]
    this.outbox = read(this.ns + 'outbox', []);      // [frame]
    this.p2pOut = read(this.ns + 'p2pOut', {});      // peer -> [p2p message]
    this.prefs = read(this.ns + 'prefs', { e2eOff: [], p2pOn: [] });
    this._timer = null;
  }

  saveSoon() {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.saveNow(), 250);
  }

  saveNow() {
    clearTimeout(this._timer);
    for (const k of Object.keys(this.convs)) {
      if (this.convs[k].length > MAX_PER_CONV) this.convs[k] = this.convs[k].slice(-MAX_PER_CONV);
    }
    const strip = (m) => {
      const { text, ...rest } = m; // never persist decrypted text of encrypted messages
      return m.enc ? rest : m;
    };
    write(this.ns + 'cursor', this.cursor);
    write(this.ns + 'convs', Object.fromEntries(Object.entries(this.convs).map(([k, list]) => [k, list.map(strip)])));
    write(this.ns + 'outbox', this.outbox);
    write(this.ns + 'p2pOut', this.p2pOut);
    write(this.ns + 'prefs', this.prefs);
  }

  clear() {
    for (const k of ['cursor', 'convs', 'outbox', 'p2pOut']) {
      try { localStorage.removeItem(PREFIX + this.ns + k); } catch {}
    }
    this.cursor = 0;
    this.convs = {};
    this.outbox = [];
    this.p2pOut = {};
  }
}
