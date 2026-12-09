// FEATURE "UDP vs TCP": the UDP variant.
// Same JSON frames as the TCP variant, but each frame travels in its own UDP datagram wrapped by
// the ReliableChannel (sequence numbers + acks + retransmission, see shared/reliable-udp.js).
// UDP has no connection, so a "connection" here is: (client address, client port, connection id).
import dgram from 'node:dgram';
import { config } from '../config.js';
import { userFromToken } from '../core/auth.js';
import { registry, newSessionId } from '../core/sessions.js';
import { safeHandle, syncSession } from '../core/chat-service.js';
import { metrics } from '../core/metrics.js';
import { logger } from '../util/logger.js';
import { ReliableChannel } from '../../../shared/reliable-udp.js';

const lossRate = Number(process.env.UDP_LOSS || 0); // e.g. UDP_LOSS=0.1 to simulate 10 % loss

export function startUdpServer() {
  const sock = dgram.createSocket('udp4');
  const peers = new Map(); // "ip:port" -> { channel, session, conn }

  function dropPeer(key, reason) {
    const p = peers.get(key);
    if (!p) return;
    peers.delete(key);
    if (p.session) registry.remove(p.session, reason);
  }

  function newPeer(key, rinfo, conn) {
    dropPeer(key, 'replaced by new hello');
    const peer = { conn, session: null, createdAt: Date.now() };
    peer.channel = new ReliableChannel({
      connId: conn,
      lossRate,
      sendDatagram: (buf) => {
        if (buf.length > 60000) {
          logger.warn('udp', `datagram of ${buf.length} bytes dropped (too large)`);
          return;
        }
        sock.send(buf, rinfo.port, rinfo.address);
        metrics.countOut('udp', buf.length);
      },
      onFrame: (frame) => onFrame(peer, key, rinfo, frame),
    });
    peers.set(key, peer);
    return peer;
  }

  function onFrame(peer, key, rinfo, frame) {
    if (!peer.session) {
      const user = frame.type === 'hello' ? userFromToken(frame.token) : null;
      if (!user) {
        peer.channel.send({ type: 'error', code: 'unauthorized', msg: 'Send a valid hello first' });
        return;
      }
      const send = (f) => {
        if (!peers.has(key)) return false;
        if (f.type === 'sync' && f.msgs.length > 1) {
          // Keep datagrams under ~1200 bytes (no IP fragmentation): pack as many messages as fit.
          let chunk = [];
          const flush = (last) => {
            const cursor = chunk.length ? chunk[chunk.length - 1].id : f.cursor;
            peer.channel.send({ type: 'sync', msgs: chunk, cursor: last ? f.cursor : cursor, more: last ? f.more : true });
            chunk = [];
          };
          for (const m of f.msgs) {
            if (chunk.length && JSON.stringify(chunk).length + JSON.stringify(m).length > config.udpMaxDatagram - 150) flush(false);
            chunk.push(m);
          }
          flush(true);
        } else {
          peer.channel.send(f);
        }
        return true;
      };
      peer.session = {
        id: newSessionId(),
        protocol: 'udp',
        device: String(frame.device || 'cli').slice(0, 16),
        remote: key,
        user: { id: user.id, username: user.username },
        send,
        close: () => peers.delete(key),
        udpStats: peer.channel.stats,
      };
      registry.add(peer.session);
      send({ type: 'welcome', v: 1, sid: peer.session.id, user, online: registry.onlineUsernames(), serverTime: Date.now(), heartbeatMs: config.heartbeatIntervalMs });
      syncSession(peer.session, frame.cursor);
      return;
    }
    const reply = safeHandle(peer.session, frame);
    if (reply) peer.channel.send(reply);
  }

  sock.on('message', (buf, rinfo) => {
    metrics.countIn('udp', buf.length);
    let pkt;
    try {
      pkt = JSON.parse(buf.toString('utf8'));
    } catch {
      return; // not ours
    }
    const key = `${rinfo.address}:${rinfo.port}`;
    let peer = peers.get(key);

    if (!peer || peer.conn !== pkt.c) {
      if (pkt.t === 'd' && pkt.f?.type === 'hello') {
        peer = newPeer(key, rinfo, pkt.c);
      } else {
        // Unknown connection (e.g. server restarted): ask the client to say hello again.
        const r = Buffer.from(JSON.stringify({ t: 'r' }));
        sock.send(r, rinfo.port, rinfo.address);
        return;
      }
    }
    if (peer.session) registry.touch(peer.session);
    peer.channel.receive(pkt);
  });

  // Retransmission timer for every connection + cleanup of sessions the reaper removed.
  setInterval(() => {
    const now = Date.now();
    for (const [key, p] of peers) {
      const gone = p.session ? !registry.get(p.session.id) : now - p.createdAt > 10000;
      if (gone) {
        peers.delete(key);
        continue;
      }
      p.channel.tick(now);
    }
  }, 50).unref();

  sock.on('error', (err) => logger.error('udp', err.message));
  sock.bind(config.udpPort, config.host, () =>
    logger.ok('udp', `raw UDP variant listening on port ${config.udpPort}${lossRate ? ` (simulating ${lossRate * 100}% loss)` : ''}`)
  );
  return sock;
}
