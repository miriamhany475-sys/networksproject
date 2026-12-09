// PROTOCOL A: "WCP/1" (WebSocket Chat Protocol), a custom JSON protocol carried in WebSocket frames.
//
//   transport : one long-lived TCP connection, upgraded from HTTP (RFC 6455), full duplex
//   framing   : one JSON object per WebSocket text frame. WebSocket already marks where each
//               message starts and ends, so two quick messages are never merged or split.
//   handshake : client → {"type":"hello","v":1,"token":…,"cursor":<last id seen>,"device":"web"}
//               server → {"type":"welcome",…} then {"type":"sync",…} with everything missed
//   liveness  : server sends WebSocket ping frames; browsers answer with pong automatically.
//               The client also sends {"type":"ping"} frames and reports its measured RTT.
// Full field list: docs/PROTOCOLS.md
import { WebSocketServer } from 'ws';
import { config } from '../config.js';
import { userFromToken } from '../core/auth.js';
import { registry, newSessionId } from '../core/sessions.js';
import { safeHandle, syncSession } from '../core/chat-service.js';
import { metrics } from '../core/metrics.js';
import { logger } from '../util/logger.js';

export const WCP_PATH = '/wcp';
const HELLO_TIMEOUT_MS = 5000;

export function createWcpServer() {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

  wss.on('connection', (ws, req) => {
    const remote = `${req.socket.remoteAddress?.replace('::ffff:', '')}:${req.socket.remotePort}`;
    let session = null;

    const raw = (frame) => {
      if (ws.readyState !== ws.OPEN) return false;
      const data = JSON.stringify(frame);
      ws.send(data);
      metrics.countOut('wcp', Buffer.byteLength(data));
      return true;
    };

    const helloTimer = setTimeout(() => {
      raw({ type: 'error', code: 'no_hello', msg: 'Send hello first' });
      ws.close(4000, 'no hello');
    }, HELLO_TIMEOUT_MS);

    ws.on('message', (data, isBinary) => {
      metrics.countIn('wcp', data.length);
      if (session) registry.touch(session);

      let frame;
      try {
        if (isBinary) throw new Error('binary');
        frame = JSON.parse(data.toString('utf8'));
      } catch {
        raw({ type: 'error', code: 'bad_json', msg: 'Each frame must be one JSON object' });
        return;
      }

      if (!session) {
        if (frame.type !== 'hello') {
          raw({ type: 'error', code: 'no_hello', msg: 'Send hello first' });
          return;
        }
        const user = userFromToken(frame.token);
        if (!user) {
          raw({ type: 'error', code: 'unauthorized', msg: 'Invalid or expired token' });
          ws.close(4001, 'unauthorized');
          return;
        }
        clearTimeout(helloTimer);
        session = {
          id: newSessionId(),
          protocol: 'wcp',
          device: String(frame.device || 'web').slice(0, 16),
          remote,
          user: { id: user.id, username: user.username },
          send: raw,
          close: (reason) => ws.terminate(),
        };
        registry.add(session);
        raw({
          type: 'welcome',
          v: 1,
          sid: session.id,
          user,
          online: registry.onlineUsernames(),
          serverTime: Date.now(),
          heartbeatMs: config.heartbeatIntervalMs,
        });
        syncSession(session, frame.cursor);
        return;
      }

      const reply = safeHandle(session, frame);
      if (reply) raw(reply);
    });

    ws.on('pong', () => session && registry.touch(session));
    ws.on('close', (code) => {
      clearTimeout(helloTimer);
      if (session) registry.remove(session, `socket closed (${code})`);
    });
    ws.on('error', (err) => logger.warn('wcp', `socket error from ${remote}: ${err.message}`));
  });

  // Protocol-level pings: even a backgrounded browser tab answers these.
  setInterval(() => {
    for (const ws of wss.clients) if (ws.readyState === ws.OPEN) ws.ping();
  }, config.heartbeatIntervalMs).unref();

  return {
    /** Attach to an http/https server's "upgrade" event. */
    handleUpgrade(req, socket, head) {
      const url = new URL(req.url, 'http://x');
      if (url.pathname !== WCP_PATH) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    },
  };
}
