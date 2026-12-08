// PROTOCOL B: "HCP/1" (HTTP Chat Protocol): plain HTTP requests for client→server,
// Server-Sent Events (one long HTTP response) for server→client.
//
//   down  : GET  /hcp/stream?token=…&cursor=…   → text/event-stream
//           each server frame is one SSE event:  "event: <type>\nid: <msg id>\ndata: <json>\n\n"
//           Chat messages carry "id:", so after a drop the browser automatically reconnects with a
//           Last-Event-ID header and the server replays everything newer (offline sync for free).
//   up    : POST /hcp/messages  (send)      → 200 {"type":"ack",…}
//           POST /hcp/receipts  (delivered) → 204
//           POST /hcp/ping      (heartbeat) → 200 {"type":"pong",…}
//           POST /hcp/signal    (WebRTC)    → 204
//           Authorization: Bearer <token>, X-Session-Id: <sid from the welcome event>
//   framing: SSE is line-based, so every frame is JSON-encoded on ONE data line (JSON escapes
//            real newlines as \n). A message containing new lines therefore cannot break framing.
//
// Difference from Protocol A: half-duplex request/response upstream + a one-way push stream,
// one HTTP request per sent message (more header bytes), but it works anywhere plain HTTP works.
import { config } from '../config.js';
import { userFromToken } from '../core/auth.js';
import { registry, newSessionId } from '../core/sessions.js';
import { safeHandle, syncSession } from '../core/chat-service.js';
import { metrics } from '../core/metrics.js';
import { sendJson, readJson, bearerToken } from '../http/http-utils.js';

const UP_ROUTES = {
  '/hcp/messages': 'send',
  '/hcp/receipts': 'receipt',
  '/hcp/ping': 'ping',
  '/hcp/signal': 'signal',
};

function writeEvent(res, type, data, id) {
  let chunk = '';
  if (id) chunk += `id: ${id}\n`;
  chunk += `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  res.write(chunk);
  metrics.countOut('hcp', Buffer.byteLength(chunk));
}

function openStream(req, res, url) {
  const user = userFromToken(url.searchParams.get('token'));
  if (!user) return sendJson(res, 401, { type: 'error', code: 'unauthorized', msg: 'Invalid token' });

  // Resume point: the larger of ?cursor and the browser's automatic Last-Event-ID.
  const cursor = Math.max(Number(url.searchParams.get('cursor')) || 0, Number(req.headers['last-event-id']) || 0);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 1000\n\n'); // reconnect after 1 s if the stream drops
  req.socket.setNoDelay(true);

  const session = {
    id: newSessionId(),
    protocol: 'hcp',
    device: String(url.searchParams.get('device') || 'web').slice(0, 16),
    remote: `${req.socket.remoteAddress?.replace('::ffff:', '')}:${req.socket.remotePort}`,
    user: { id: user.id, username: user.username },
    send(frame) {
      if (res.writableEnded || res.destroyed) return false;
      if (frame.type === 'msg') {
        writeEvent(res, 'msg', frame.m, frame.m.id || undefined);
      } else if (frame.type === 'sync') {
        // Each stored message becomes its own event with an id, so Last-Event-ID stays exact.
        for (const m of frame.msgs) writeEvent(res, 'msg', m, m.id);
        writeEvent(res, 'sync', { cursor: frame.cursor, more: frame.more, count: frame.msgs.length });
      } else {
        writeEvent(res, frame.type, frame);
      }
      return true;
    },
    close() {
      if (!res.writableEnded) res.end();
    },
  };

  registry.add(session);
  session.send({
    type: 'welcome',
    v: 1,
    sid: session.id,
    user,
    online: registry.onlineUsernames(),
    serverTime: Date.now(),
    heartbeatMs: config.heartbeatIntervalMs,
  });
  syncSession(session, cursor);

  // Server heartbeat so the client can tell a live stream from a dead one.
  const hb = setInterval(() => session.send({ type: 'hb', t: Date.now() }), config.heartbeatIntervalMs);
  req.on('close', () => {
    clearInterval(hb);
    registry.remove(session, 'stream closed');
  });
}

async function handleUp(req, res, frameType) {
  const user = userFromToken(bearerToken(req));
  if (!user) return sendJson(res, 401, { type: 'error', code: 'unauthorized', msg: 'Invalid token' });

  const { value: body, bytes } = await readJson(req);
  metrics.countIn('hcp', bytes + 200); // ~200 bytes of HTTP request headers on top of the body

  // Find the SSE session this request belongs to (so we don't echo to it and can mark it alive).
  let session = registry.get(String(req.headers['x-session-id'] || ''));
  if (!session || session.user.id !== user.id) {
    // Stream not (yet) open, e.g. right after coming back online: handle with a detached session.
    session = { id: 'detached', protocol: 'hcp', device: 'web', remote: '', user, send: () => false, close() {} };
  }

  const reply = safeHandle(session, { ...body, type: frameType });
  if (!reply) {
    res.writeHead(204).end();
    return;
  }
  const status = reply.type === 'error' ? 400 : 200;
  const n = sendJson(res, status, reply);
  metrics.countOut('hcp', n + 150);
}

/** Returns true if the request was an HCP request and has been handled. */
export async function handleHcp(req, res, url) {
  if (url.pathname === '/hcp/stream' && req.method === 'GET') {
    openStream(req, res, url);
    return true;
  }
  const type = UP_ROUTES[url.pathname];
  if (type && req.method === 'POST') {
    await handleUp(req, res, type);
    return true;
  }
  return false;
}
