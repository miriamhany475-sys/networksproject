// Registry of every live client connection, whatever protocol it uses.
//
// Each protocol adapter wraps its connection in a "session" object with the same shape:
//   { id, protocol, device, remote, user: {id, username}, connectedAt, lastSeen,
//     send(frame) -> boolean, close(reason) }
// The chat service only ever talks to sessions, so a WebSocket phone, an HTTP/SSE phone,
// a TCP terminal and a UDP terminal can all chat with each other.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { logger } from '../util/logger.js';
import { metrics } from './metrics.js';

const sessions = new Map();     // id -> session
const byUser = new Map();       // userId -> Set<session>

metrics.setSessionsProvider(() => [...sessions.values()]);

export function newSessionId() {
  return crypto.randomBytes(6).toString('hex');
}

export const registry = {
  add(session) {
    session.connectedAt = Date.now();
    session.lastSeen = Date.now();
    sessions.set(session.id, session);
    let set = byUser.get(session.user.id);
    const cameOnline = !set || set.size === 0;
    if (!set) byUser.set(session.user.id, (set = new Set()));
    set.add(session);
    logger.net(session.protocol, `+ ${session.user.username} connected (${session.device}, ${session.remote}) · ${sessions.size} active`);
    if (cameOnline) this.broadcast({ type: 'presence', user: session.user.username, online: true });
  },

  remove(session, reason = 'closed') {
    if (!sessions.delete(session.id)) return; // already removed
    const set = byUser.get(session.user.id);
    set?.delete(session);
    logger.net(session.protocol, `- ${session.user.username} disconnected (${reason}) · ${sessions.size} active`);
    if (!set || set.size === 0) {
      byUser.delete(session.user.id);
      this.broadcast({ type: 'presence', user: session.user.username, online: false });
    }
  },

  touch(session) {
    session.lastSeen = Date.now();
  },

  get: (id) => sessions.get(id),
  all: () => [...sessions.values()],
  isOnline: (userId) => (byUser.get(userId)?.size || 0) > 0,
  onlineUsernames: () => [...new Set([...sessions.values()].map((s) => s.user.username))],

  /** Sends a frame to every live session of a user, optionally skipping one session. */
  sendToUser(userId, frame, exceptSessionId) {
    let n = 0;
    for (const s of byUser.get(userId) || []) {
      if (s.id === exceptSessionId) continue;
      if (s.send(frame)) n++;
    }
    return n;
  },

  broadcast(frame) {
    for (const s of sessions.values()) s.send(frame);
  },
};

// Reaper: a phone in airplane mode never says goodbye, so we drop any session that has been
// silent for longer than deadAfterMs (every client sends a heartbeat every few seconds).
setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (now - s.lastSeen > config.deadAfterMs) {
      s.close('heartbeat timeout');
      registry.remove(s, 'heartbeat timeout');
    }
  }
}, 1000).unref();
