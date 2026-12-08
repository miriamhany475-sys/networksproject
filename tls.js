// Self-signed TLS certificate for the optional HTTPS listener (port 3443).
// Why HTTPS at all? Browsers only enable some APIs on "secure" pages (https or localhost):
//   * crypto.subtle (fast native AES/PBKDF2; we fall back to the pure-JS noble library otherwise)
//   * microphone permission, which unlocks local IP candidates for LAN-only WebRTC (P2P feature)
// The certificate is self-signed, so phones show a warning once: tap "Advanced" → "Proceed".
import fs from 'node:fs';
import path from 'node:path';
import selfsigned from 'selfsigned';
import { config } from '../config.js';
import { lanAddresses } from './rest-api.js';

export async function loadOrCreateCert() {
  const dir = path.join(config.dataDir, 'tls');
  fs.mkdirSync(dir, { recursive: true });
  const ips = lanAddresses().map((a) => a.address).sort();
  const metaFile = path.join(dir, 'meta.json');
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');

  try {
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (JSON.stringify(meta.ips) === JSON.stringify(ips)) {
      return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
    }
  } catch {
    /* first run or IPs changed: generate a new certificate */
  }

  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    ...ips.map((ip) => ({ type: 7, ip })),
  ];
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'csen503-chat.local' }], {
    keyType: 'ec',
    curve: 'P-256',
    algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames }],
  });
  fs.writeFileSync(keyFile, pems.private);
  fs.writeFileSync(certFile, pems.cert);
  fs.writeFileSync(metaFile, JSON.stringify({ ips, created: new Date().toISOString() }));
  return { key: pems.private, cert: pems.cert };
}
