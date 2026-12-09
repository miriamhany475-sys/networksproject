// Control-plane REST API shared by every client: accounts, user list, groups, server info.
// (The chat itself, meaning sending, receiving and sync, runs over Protocol A or Protocol B.)
import os from 'node:os';
import QRCode from 'qrcode';
import { config } from '../config.js';
import { register, login, logout, userFromToken, AuthError } from '../core/auth.js';
import { store } from '../storage/db.js';
import { registry } from '../core/sessions.js';
import { metrics } from '../core/metrics.js';
import { announceGroup, announceUser } from '../core/chat-service.js';
import { sendJson, readJson, bearerToken } from './http-utils.js';

export function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) {
        out.push({ iface: name, address: a.address });
      }
    }
  }
  // Wi-Fi first (macOS en0, Linux wlan*/wl*, Windows "Wi-Fi"), VPN tunnels last.
  const rank = (n) => (/^(en0|wlan|wl|wi-?fi)/i.test(n) ? 0 : /^(utun|tun|tap|vpn)/i.test(n) ? 2 : 1);
  return out.sort((a, b) => rank(a.iface) - rank(b.iface));
}

export function serverUrls() {
  const ips = lanAddresses().map((a) => a.address);
  if (!ips.length) ips.push('localhost');
  return {
    http: ips.map((ip) => `http://${ip}:${config.httpPort}`),
    https: config.httpsPort ? ips.map((ip) => `https://${ip}:${config.httpsPort}`) : [],
  };
}

function groupWire(g) {
  return { id: Number(g.id), name: g.name, members: store.groupMembers(g.id).map((m) => m.username) };
}

function requireUser(req) {
  const user = userFromToken(bearerToken(req));
  if (!user) throw new AuthError('unauthorized', 'Please log in again', 401);
  return user;
}

export async function handleApi(req, res, url) {
  const p = url.pathname;
  if (!p.startsWith('/api/')) return false;
  try {
    if (p === '/api/register' && req.method === 'POST') {
      const result = register((await readJson(req)).value);
      announceUser(result.user);
      sendJson(res, 201, result);
    } else if (p === '/api/login' && req.method === 'POST') {
      sendJson(res, 200, login((await readJson(req)).value));
    } else if (p === '/api/logout' && req.method === 'POST') {
      logout(bearerToken(req));
      res.writeHead(204).end();
    } else if (p === '/api/me' && req.method === 'GET') {
      sendJson(res, 200, requireUser(req));
    } else if (p === '/api/users' && req.method === 'GET') {
      requireUser(req);
      const online = new Set(registry.onlineUsernames());
      sendJson(res, 200, store.listUsers().map((u) => ({ username: u.username, pubkey: u.pubkey, online: online.has(u.username) })));
    } else if (p === '/api/groups' && req.method === 'GET') {
      const me = requireUser(req);
      sendJson(res, 200, store.groupsForUser(me.id).map(groupWire));
    } else if (p === '/api/groups' && req.method === 'POST') {
      const me = requireUser(req);
      const { name, members } = (await readJson(req)).value;
      const cleanName = String(name || '').trim().slice(0, 40);
      if (!cleanName) throw new AuthError('bad_name', 'Group name required');
      const ids = [];
      for (const uname of Array.isArray(members) ? members : []) {
        const u = store.userByName(String(uname));
        if (!u) throw new AuthError('no_such_user', `No user called ${uname}`);
        ids.push(u.id);
      }
      const gid = store.createGroup(cleanName, me.id, ids);
      const group = groupWire(store.groupById(gid));
      announceGroup(group, store.groupMembers(gid).map((m) => m.id));
      sendJson(res, 201, group);
    } else if (p === '/api/info' && req.method === 'GET') {
      sendJson(res, 200, {
        name: 'CSEN 503 Real-Time Chat',
        urls: serverUrls(),
        ports: { http: config.httpPort, https: config.httpsPort, tcp: config.tcpPort, udp: config.udpPort },
        protocols: ['wcp (WebSocket)', 'hcp (HTTP + SSE)', 'tcp (raw, length-prefixed)', 'udp (raw, reliable ARQ)'],
      });
    } else if (p === '/api/qr.svg' && req.method === 'GET') {
      const svg = await QRCode.toString(url.searchParams.get('text') || serverUrls().http[0], {
        type: 'svg', margin: 1, color: { dark: '#111b21', light: '#ffffff' },
      });
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }).end(svg);
    } else if (p === '/api/metrics' && req.method === 'GET') {
      sendJson(res, 200, { ...metrics.snapshot(), counts: store.counts(), events: metrics.recentEvents() });
    } else if (p === '/api/metrics/stream' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      const push = (snap) => {
        const data = { ...snap, counts: store.counts(), events: metrics.recentEvents(), urls: serverUrls() };
        res.write(`event: metrics\ndata: ${JSON.stringify(data)}\n\n`);
      };
      push(metrics.snapshot());
      const off = metrics.subscribe(push);
      req.on('close', off);
    } else {
      sendJson(res, 404, { type: 'error', code: 'not_found', msg: 'Unknown API route' });
    }
  } catch (err) {
    const status = err.status || (err instanceof AuthError ? 400 : 500);
    sendJson(res, status, { type: 'error', code: err.code || 'server_error', msg: err.message });
  }
  return true;
}
