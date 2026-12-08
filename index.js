// Entry point: starts every listener and wires the modules together.
//
//   :3000  HTTP   web app, REST API, Protocol A (WebSocket at /wcp), Protocol B (HTTP+SSE at /hcp/*)
//   :3443  HTTPS  the same over TLS (self-signed)
//   :5050  TCP    raw TCP variant   (feature: UDP vs TCP)
//   :5051  UDP    raw UDP variant   (feature: UDP vs TCP)
import http from 'node:http';
import path from 'node:path';
import https from 'node:https';
import QRCode from 'qrcode';
import { config } from './config.js';
import { logger } from './util/logger.js';
import { store } from './storage/db.js';
import { registry } from './core/sessions.js';
import { metrics } from './core/metrics.js';
import { handleApi, serverUrls } from './http/rest-api.js';
import { serveStatic, sendJson } from './http/http-utils.js';
import { loadOrCreateCert } from './http/tls.js';
import { createWcpServer } from './protocols/wcp-websocket.js';
import { handleHcp } from './protocols/hcp-http-sse.js';
import { startTcpServer } from './protocols/tcp-raw.js';
import { startUdpServer } from './protocols/udp-reliable.js';

const wcp = createWcpServer();

async function onRequest(req, res) {
  const url = new URL(req.url, 'http://localhost');
  // CORS: lets the Expo app run in "web" mode during development (auth uses bearer tokens, not cookies).
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/hcp/')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Session-Id');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
  }
  try {
    if (await handleApi(req, res, url)) return;
    // The design document (print it to PDF from the browser) and the latest benchmark numbers it shows.
    if (url.pathname === '/report' && serveStatic(path.join(config.rootDir, 'docs'), req, res, '/design-document.html')) return;
    if (url.pathname === '/report/bench.json' && serveStatic(path.join(config.rootDir, 'bench', 'results'), req, res, '/latest.json')) return;
    if (await handleHcp(req, res, url)) return;
    if (req.method === 'GET' && serveStatic(config.webClientDir, req, res, url.pathname)) return;
    sendJson(res, 404, { type: 'error', code: 'not_found', msg: 'Not found' });
  } catch (err) {
    logger.error('http', err.stack || String(err));
    if (!res.headersSent) sendJson(res, err.status || 500, { type: 'error', code: 'server_error', msg: err.message });
  }
}

function listen(server, port, label) {
  server.on('upgrade', (req, socket, head) => wcp.handleUpgrade(req, socket, head));
  server.keepAliveTimeout = 65000;
  return new Promise((resolve) =>
    server.listen(port, config.host, () => {
      logger.ok(label, `listening on port ${port}`);
      resolve();
    })
  );
}

async function main() {
  await listen(http.createServer(onRequest), config.httpPort, 'http');
  if (config.httpsPort) {
    try {
      const creds = await loadOrCreateCert();
      await listen(https.createServer(creds, onRequest), config.httpsPort, 'https');
    } catch (err) {
      logger.warn('https', `HTTPS disabled: ${err.message}`);
    }
  }
  startTcpServer();
  startUdpServer();

  const urls = serverUrls();
  const main = urls.http[0];
  console.log('\n\x1b[35m─────────────────────────────────────────────────────────\x1b[0m');
  console.log('\x1b[1m   CSEN 503 Chat server is running\x1b[0m');
  console.log(`   On the phones (same Wi-Fi/hotspot) open:  \x1b[1m${urls.http.join('   ')}\x1b[0m`);
  console.log(`   On this laptop open:                      http://localhost:${config.httpPort}`);
  if (urls.https.length) console.log(`   Secure version (tap "Proceed"):           ${urls.https.join('   ')}`);
  console.log(`   Live metrics dashboard:                   http://localhost:${config.httpPort}/dashboard`);
  console.log(`   Database file:                            ${store.file}`);
  console.log('\x1b[35m─────────────────────────────────────────────────────────\x1b[0m\n');
  console.log(await QRCode.toString(main, { type: 'terminal', small: true }));

  // A compact metrics line in the terminal every 10 s (the dashboard updates every second).
  setInterval(() => {
    const s = metrics.snapshot();
    logger.info(
      'metrics',
      `connections=${s.activeConnections} (ws ${s.connectionsByProtocol.wcp}, http ${s.connectionsByProtocol.hcp}, tcp ${s.connectionsByProtocol.tcp}, udp ${s.connectionsByProtocol.udp}) ` +
        `in=${s.rates.msgsInPerSec}/s out=${s.rates.msgsOutPerSec}/s avgRTT=${s.avgRttMs == null ? '–' : s.avgRttMs.toFixed(1) + 'ms'}`
    );
  }, 10000).unref();
}

function shutdown() {
  logger.warn('server', 'shutting down…');
  for (const s of registry.all()) s.close('server shutdown');
  store.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((err) => {
  logger.error('server', err.stack || String(err));
  process.exit(1);
});
