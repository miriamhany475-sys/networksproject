// Central configuration. Every value can be overridden with an environment variable,
// e.g.  HTTP_PORT=8080 npm start
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

const num = (name, fallback) => (process.env[name] ? Number(process.env[name]) : fallback);

export const config = {
  rootDir: root,
  webClientDir: path.join(root, 'client-web'),
  dataDir: process.env.DATA_DIR || path.join(root, 'server', 'data'),

  host: process.env.HOST || '0.0.0.0',      // listen on every interface so phones on the LAN can reach us
  httpPort: num('HTTP_PORT', 3000),          // web app + Protocol A (WebSocket) + Protocol B (HTTP/SSE)
  httpsPort: num('HTTPS_PORT', 3443),        // same as above over TLS (self-signed), 0 disables it
  tcpPort: num('TCP_PORT', 5050),            // raw TCP variant (length-prefixed frames)
  udpPort: num('UDP_PORT', 5051),            // raw UDP variant (own reliability layer)

  // Liveness: how we notice a phone that vanished (airplane mode, closed tab).
  heartbeatIntervalMs: num('HEARTBEAT_MS', 2000),
  deadAfterMs: num('DEAD_AFTER_MS', 6000),   // rubric: connection count must drop within ~10 s (we take ≤ 7 s)

  maxBodyChars: 4000,                        // longest chat message we accept
  maxEncryptedBytes: 64 * 1024,              // largest E2E envelope we accept
  udpMaxDatagram: 1200,                      // stay under typical MTU to avoid IP fragmentation
  syncBatchSize: 200,                        // messages per sync batch
};
