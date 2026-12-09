// FEATURE "UDP vs TCP": the TCP variant.
// Raw TCP sockets (net module) carrying the same JSON frames as Protocol A, delimited with a
// 4-byte length prefix (see frame-codec.js). TCP itself guarantees delivery and order, so this
// side needs no extra reliability logic: compare with udp-reliable.js.
import net from 'node:net';
import { config } from '../config.js';
import { userFromToken } from '../core/auth.js';
import { registry, newSessionId } from '../core/sessions.js';
import { safeHandle, syncSession } from '../core/chat-service.js';
import { metrics } from '../core/metrics.js';
import { logger } from '../util/logger.js';
import { encodeFrame, FrameDecoder } from './frame-codec.js';

export function startTcpServer() {
  const server = net.createServer((sock) => {
    sock.setNoDelay(true); // disable Nagle: send small chat frames immediately
    const remote = `${sock.remoteAddress?.replace('::ffff:', '')}:${sock.remotePort}`;
    let session = null;

    const raw = (frame) => {
      if (sock.destroyed) return false;
      const buf = encodeFrame(frame);
      sock.write(buf);
      metrics.countOut('tcp', buf.length);
      return true;
    };

    const decoder = new FrameDecoder(
      (frame, bytes) => {
        metrics.countIn('tcp', bytes);
        if (!session) {
          const user = frame.type === 'hello' ? userFromToken(frame.token) : null;
          if (!user) {
            raw({ type: 'error', code: 'unauthorized', msg: 'Send a valid hello first' });
            sock.end();
            return;
          }
          session = {
            id: newSessionId(),
            protocol: 'tcp',
            device: String(frame.device || 'cli').slice(0, 16),
            remote,
            user: { id: user.id, username: user.username },
            send: raw,
            close: () => sock.destroy(),
          };
          registry.add(session);
          raw({ type: 'welcome', v: 1, sid: session.id, user, online: registry.onlineUsernames(), serverTime: Date.now(), heartbeatMs: config.heartbeatIntervalMs });
          syncSession(session, frame.cursor);
          return;
        }
        const reply = safeHandle(session, frame);
        if (reply) raw(reply);
      },
      (err) => raw({ type: 'error', code: 'bad_frame', msg: err.message })
    );

    sock.on('data', (chunk) => decoder.push(chunk));
    sock.on('close', () => session && registry.remove(session, 'tcp closed'));
    sock.on('error', (err) => logger.warn('tcp', `${remote}: ${err.message}`));
  });

  server.listen(config.tcpPort, config.host, () => logger.ok('tcp', `raw TCP variant listening on port ${config.tcpPort}`));
  server.on('error', (err) => logger.error('tcp', err.message));
  return server;
}
