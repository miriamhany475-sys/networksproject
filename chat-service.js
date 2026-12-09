// Protocol-independent chat logic. Every protocol adapter decodes its wire format into the same
// "frame" objects (see docs/PROTOCOLS.md) and calls handleFrame(). This keeps routing, storage,
// de-duplication and offline sync in one place.
import { config } from '../config.js';
import { logger } from '../util/logger.js';
import { store } from '../storage/db.js';
import { registry } from './sessions.js';
import { metrics } from './metrics.js';

export class FrameError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const CMID_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** Converts a database row into the message object sent on the wire. */
export function rowToWire(row) {
  const m = {
    id: Number(row.id),
    cmid: row.cmid,
    from: row.sender_name,
    to:
      row.kind === 'dm'
        ? { kind: 'dm', id: row.target_name }
        : { kind: 'group', id: Number(row.target_id), name: row.target_name },
    body: row.body,
    ts: row.created_at,
    via: row.via,
  };
  if (row.enc) m.enc = JSON.parse(row.enc);
  if (row.rcpt_at) m.rcpt = row.rcpt_at;
  return m;
}

function preview(text, n = 60) {
  const flat = JSON.stringify(text);
  return flat.length > n ? flat.slice(0, n) + '…"' : flat;
}

function resolveTarget(sender, to) {
  if (!to || (to.kind !== 'dm' && to.kind !== 'group')) throw new FrameError('bad_target', 'Missing or invalid "to"');
  if (to.kind === 'dm') {
    const target = store.userByName(String(to.id));
    if (!target) throw new FrameError('no_such_user', `No user called ${to.id}`);
    return { kind: 'dm', targetId: target.id, targetName: target.username, recipients: [sender.id, target.id] };
  }
  const gid = Number(to.id);
  const group = store.groupById(gid);
  if (!group) throw new FrameError('no_such_group', 'Group not found');
  if (!store.isMember(gid, sender.id)) throw new FrameError('not_member', 'You are not in this group');
  return {
    kind: 'group',
    targetId: gid,
    targetName: group.name,
    recipients: store.groupMembers(gid).map((m) => m.id),
  };
}

function validateSend(frame) {
  if (!CMID_RE.test(String(frame.cmid || ''))) throw new FrameError('bad_cmid', 'cmid must be 8-64 url-safe chars');
  if (typeof frame.body !== 'string') throw new FrameError('bad_body', 'body must be a string');
  if (frame.enc != null) {
    if (typeof frame.enc !== 'object') throw new FrameError('bad_enc', 'enc must be an object');
    if (frame.body !== '') throw new FrameError('bad_body', 'Encrypted messages must have an empty body');
    if (JSON.stringify(frame.enc).length > config.maxEncryptedBytes) throw new FrameError('too_big', 'Envelope too large');
  } else {
    if (frame.body.length === 0) throw new FrameError('empty', 'Empty message');
    if (frame.body.length > config.maxBodyChars) throw new FrameError('too_big', `Max ${config.maxBodyChars} characters`);
  }
}

/** Sends everything newer than `cursor` to one session, in batches. */
export function syncSession(session, cursor) {
  let from = Math.max(0, Number(cursor) || 0);
  let sent = 0;
  for (;;) {
    const rows = store.messagesSince(session.user.id, from, config.syncBatchSize);
    const msgs = rows.map(rowToWire);
    if (msgs.length) from = msgs[msgs.length - 1].id;
    const more = rows.length === config.syncBatchSize;
    session.send({ type: 'sync', msgs, cursor: from, more });
    sent += msgs.length;
    if (!more) break;
  }
  if (sent) logger.info(session.protocol, `synced ${sent} missed message(s) to ${session.user.username}`);
  return sent;
}

function handleSend(session, frame) {
  const started = process.hrtime.bigint();
  validateSend(frame);
  const sender = session.user;
  const t = resolveTarget(sender, frame.to);

  // Ephemeral frames (used by the in-app benchmark) are relayed live but never stored.
  if (frame.eph) {
    const m = {
      id: 0, cmid: frame.cmid, from: sender.username, eph: true, x: frame.x ?? null,
      to: t.kind === 'dm' ? { kind: 'dm', id: t.targetName } : { kind: 'group', id: t.targetId, name: t.targetName },
      body: frame.body, enc: frame.enc ?? undefined, ts: Date.now(), via: session.protocol,
    };
    for (const uid of t.recipients) if (uid !== sender.id) registry.sendToUser(uid, { type: 'msg', m });
    return { type: 'ack', cmid: frame.cmid, id: 0, ts: m.ts, eph: true };
  }

  const res = store.insertMessage(
    {
      cmid: frame.cmid,
      senderId: sender.id,
      kind: t.kind,
      targetId: t.targetId,
      body: frame.body,
      enc: frame.enc ? JSON.stringify(frame.enc) : null,
      via: session.protocol,
    },
    t.recipients
  );

  if (res.duplicate) {
    // A retry of something we already stored: confirm it again, deliver nothing new.
    logger.warn(session.protocol, `duplicate send ignored (cmid ${frame.cmid}) from ${sender.username}`);
    return { type: 'ack', cmid: frame.cmid, id: res.id, ts: res.createdAt, dup: true };
  }

  const m = {
    id: res.id,
    cmid: frame.cmid,
    from: sender.username,
    to: t.kind === 'dm' ? { kind: 'dm', id: t.targetName } : { kind: 'group', id: t.targetId, name: t.targetName },
    body: frame.body,
    ts: res.createdAt,
    via: session.protocol,
  };
  if (frame.enc) m.enc = frame.enc;

  // Fan-out: every recipient's live sessions (the sender's other devices included).
  // On ordered channels (WebSocket/TCP/UDP) the ack tells the sender everything, so its own
  // session is skipped. On HTTP+SSE the ack travels on a different connection than the stream,
  // so the sender also gets its own message on the stream: that keeps Last-Event-ID exact.
  const skip = session.protocol === 'hcp' ? undefined : session.id;
  let pushed = 0;
  for (const uid of t.recipients) pushed += registry.sendToUser(uid, { type: 'msg', m }, skip);

  const where = t.kind === 'dm' ? t.targetName : `group "${t.targetName}"`;
  const content = frame.enc
    ? `CIPHERTEXT ${preview(frame.enc.ct || Object.values(frame.enc.per || {})[0]?.ct || '', 48)} (${frame.enc.alg})`
    : `text ${preview(frame.body)}`;
  logger.msg(session.protocol, `#${m.id} ${sender.username} → ${where} | ${content} | live to ${pushed} session(s)`);

  metrics.addProcessing(Number(process.hrtime.bigint() - started) / 1e6);
  return { type: 'ack', cmid: frame.cmid, id: m.id, ts: m.ts };
}

function handleReceipt(session, frame) {
  const ids = (Array.isArray(frame.ids) ? frame.ids : []).map(Number).filter((n) => n > 0).slice(0, 500);
  if (!ids.length) return null;
  for (const meta of store.markDelivered(session.user.id, ids)) {
    const by = meta.kind === 'dm' ? session.user.username : 'all members';
    registry.sendToUser(meta.sender_id, { type: 'receipt', ids: [Number(meta.id)], by, at: Date.now() });
  }
  return null;
}

function handleSignal(session, frame) {
  // WebRTC signaling for the peer-to-peer feature: relayed live, never stored.
  const target = store.userByName(String(frame.to || ''));
  if (!target) throw new FrameError('no_such_user', 'No such user');
  if (JSON.stringify(frame.data ?? null).length > 32 * 1024) throw new FrameError('too_big', 'Signal too large');
  const n = registry.sendToUser(target.id, { type: 'signal', from: session.user.username, data: frame.data });
  const kind = frame.data?.sdp?.type || (frame.data?.candidate ? 'ice' : frame.data?.kind || 'data');
  logger.info('p2p', `signaling ${session.user.username} → ${target.username} (${kind}) [server never sees P2P chat]`);
  return n ? null : { type: 'signal-fail', to: target.username, reason: 'offline' };
}

/**
 * Handles one decoded frame from a session.
 * Returns a reply frame for the caller (or null). Throws FrameError on bad input.
 */
export function handleFrame(session, frame) {
  registry.touch(session);
  switch (frame?.type) {
    case 'send':
      return handleSend(session, frame);
    case 'sync':
      syncSession(session, frame.cursor);
      return null;
    case 'receipt':
      return handleReceipt(session, frame);
    case 'ping':
      if (frame.rtt != null) metrics.addRtt(Number(frame.rtt));
      return { type: 'pong', t: frame.t, st: Date.now() };
    case 'signal':
      return handleSignal(session, frame);
    case 'bye':
      session.close('client said bye');
      registry.remove(session, 'client said bye');
      return null;
    default:
      throw new FrameError('unknown_type', `Unknown frame type "${frame?.type}"`);
  }
}

/** Wraps handleFrame so protocol adapters get an error frame instead of an exception. */
export function safeHandle(session, frame) {
  try {
    return handleFrame(session, frame);
  } catch (err) {
    if (!(err instanceof FrameError)) logger.error(session.protocol, err.stack || String(err));
    return { type: 'error', code: err.code || 'server_error', msg: err.message, cmid: frame?.cmid };
  }
}

/** Called by the REST API when a group is created so members see it immediately. */
export function announceGroup(group, memberIds) {
  for (const id of memberIds) registry.sendToUser(id, { type: 'group', group });
}

export function announceUser(user) {
  registry.broadcast({ type: 'user', user: { username: user.username, pubkey: user.pubkey } });
}
