# CSEN 503 Chat: Real-Time Client-Server Messaging System

**CSEN 503 · Winter 2026 course project.** A laptop runs the server; every team member's phone is a client
(mobile web app, no install). The interface follows WhatsApp's layout with a pink theme. Messages are
delivered in real time, survive airplane mode, never get lost or duplicated, and can be end-to-end
encrypted. Two application-layer protocols (WebSocket and HTTP + SSE) run side by side, and all six
optional features are implemented.

| Laptop browser | Phone: chats | Phone: chat | Native app | Server dashboard |
|---|---|---|---|---|
| <img src="docs/screenshots/web-desktop.png" width="300"> | <img src="docs/screenshots/web-phone-list.png" width="140"> | <img src="docs/screenshots/web-phone-chat.png" width="140"> | <img src="docs/screenshots/native-chat.png" width="140"> | <img src="docs/screenshots/dashboard.png" width="260"> |

**Documents:** [Design document (PDF, 3 pages)](docs/Design-Document.pdf) ·
[Protocol spec](docs/PROTOCOLS.md) · [Features](docs/FEATURES.md) ·
[Demo checklist](docs/DEMO-CHECKLIST.md) · [Oral defense guide](docs/ORAL-DEFENSE-GUIDE.md) ·
[Benchmark results](bench/results/latest.md)

---

## Run it (5 minutes)

1. Install **Node.js 22.13 or newer** (24 LTS recommended) from <https://nodejs.org>. Nothing else is needed (SQLite is built into Node).
2. In this folder:
   ```bash
   npm install
   npm start
   ```
   The terminal prints the address for phones (for example `http://192.168.1.20:3000`) and a QR code.
   On macOS, click **Allow** when asked whether `node` may accept incoming connections.
3. On the laptop open **http://localhost:3000** (do not double-click `index.html`: opened as a file, the
   browser blocks the app and you only see plain text).
4. Connect the phones to the **same Wi-Fi / hotspot** as the laptop and open the address Terminal printed
   (or scan the QR). Create an account on each phone. That's it.
5. Live metrics: `http://localhost:3000/dashboard` on the laptop.

Optional: `https://<laptop-IP>:3443` is the same app over TLS (self-signed: tap *Advanced → Proceed*).
It is only needed for LAN-only P2P (see FEATURES.md §6).

| Command | What it does |
|---|---|
| `npm start` | start the server (HTTP 3000, HTTPS 3443, TCP 5050, UDP 5051) |
| `npm test` | 20 automated end-to-end tests, one per rubric item (uses its own temporary DB) |
| `npm run bench` | performance measurements → `bench/results/latest.md` |
| `npm run cli -- --transport udp --host <IP> --user mina` | terminal client over raw UDP (or `tcp`, `ws`, `http`) |
| `npm run reset-db` | delete all users/messages for a clean demo |

Environment overrides: `HTTP_PORT`, `HTTPS_PORT` (0 = off), `TCP_PORT`, `UDP_PORT`, `DATA_DIR`,
`HEARTBEAT_MS`, `DEAD_AFTER_MS`, `UDP_LOSS` (e.g. `0.1` = simulate 10 % loss on the server's UDP side).

## Repository layout

```
server/                  Node.js server
  src/index.js           starts every listener, static files, /dashboard, /report
  src/config.js          ports, heartbeat timing, limits
  src/core/              protocol-independent logic
    chat-service.js        validate → store → fan-out → ack, sync, receipts, signaling relay
    sessions.js            registry of live connections (any protocol) + dead-session reaper
    auth.js                registration / login (scrypt of a client-derived key)
    metrics.js             real-time statistics for the dashboard
  src/protocols/         one adapter per wire protocol
    wcp-websocket.js       Protocol A · WCP/1 over WebSocket
    hcp-http-sse.js        Protocol B · HCP/1 over HTTP + Server-Sent Events
    tcp-raw.js, frame-codec.js   raw TCP, length-prefixed frames
    udp-reliable.js        raw UDP + reliability layer
  src/storage/db.js      SQLite schema and queries
  src/http/              REST API, static files, TLS certificate
client-web/              mobile web app (served by the server; no build step)
  js/transports/         client side of Protocol A and B (+ heartbeat)
  js/main.js             state, outbox, sync, E2E, groups · render.js UI · p2p.js WebRTC · bench.js benchmark
  dashboard.html         live server metrics
client-native/           React Native app (Expo), feature "web vs native"
client-cli/              terminal client (TCP / UDP / WS / HTTP) + shared Node clients
shared/                  code used by server and clients
  e2e-core.js            key derivation + end-to-end encryption
  reliable-udp.js        sequence numbers, acks, retransmission, window
tests/run-all.js         end-to-end tests
bench/                   performance scripts and results
docs/                    design PDF (+ printable HTML source), protocol spec, guides, screenshots
```

## How the rubric is covered

| Rubric item | How | Where | Test |
|---|---|---|---|
| All clients connect | phones open a URL/QR; server on `0.0.0.0`; session saved, reopening rejoins | `server/src/index.js`, `rest-api.js` | `npm test` "all clients connect" |
| Instant sync after offline | heartbeat detects the drop, auto-reconnect, `hello.cursor` → `sync` of everything missed | `chat-service.js syncSession`, `transports/*` | scenario B (A, B and UDP) |
| Real-time metrics | connections per protocol, msgs/s, bytes/s, avg RTT, processing time, sessions, log | `core/metrics.js`, `/dashboard` | metrics test |
| Message encapsulation | one JSON per WebSocket frame / SSE event / length-prefixed TCP frame / UDP datagram | `protocols/*` | special characters + burst on all protocols |
| No message loss | outbox until ack, store before ack, cursor sync | `main.js flushOutbox`, `db.js` | numbered 1…60, scenario B |
| No duplication | `UNIQUE(sender, cmid)` + client merge by sender+cmid | `db.js insertMessage`, `main.js upsert` | retry with same cmid |
| Simultaneous clients | event loop, non-blocking sockets | `protocols/*` | silent phone, joining device, same-moment sends |
| Bi-directional | any client ↔ any client, across protocols | `chat-service.js` | circle A→B→C→D→A |
| Distinct chat logs | per-conversation logs `dm:<user>` / `g:<id>` | `main.js convKeyOf`, `render.js` | UI |
| Two application protocols | A = WCP/1 over WebSocket, B = HCP/1 over HTTP+SSE, switch per phone | `docs/PROTOCOLS.md` | A and B tests |
| Graceful closed sockets | per-socket handlers, reaper after 6 s silence | `core/sessions.js` | closed socket + airplane tests |
| Modular codebase | split by responsibility (above) | | |
| Additional features | registration/storage, E2E, groups, web vs native, UDP vs TCP, P2P | `docs/FEATURES.md` | feature tests |

## Native app (web vs native feature)

```bash
cd client-native
npm install
npx expo start --lan
```
Install **Expo Go** on the phone (it must support Expo SDK 58), scan the QR shown by Expo, then type the
chat server address (`<laptop-IP>:3000`) on the login screen. The laptop and phone must be on the same network.

## Performance evaluation

* `npm run bench` (laptop): protocol comparison, scalability (1–100 receivers), encryption cost, UDP vs TCP under loss.
  Writes `bench/results/latest.md` and `latest.json`.
* On the phones: ⋮ → Settings → **Benchmark** → phone⇄server, phone⇄phone (via server) and phone⇄phone (P2P)
  round trips, with a note field for distance (near/far). "Copy as table" and paste below.
* The design PDF reads `latest.json`: run the bench on the demo laptop, open `http://localhost:3000/report`,
  print → Save as PDF → replace `docs/Design-Document.pdf`.

### Wi-Fi measurements from our phones
_Paste the table copied from the app's Benchmark panel here (near the hotspot vs far away, Protocol A vs B, P2P)._

## Team

| Name | ID |
|---|---|
| Jolie Sameh | 64-2903 |
| Hala Wafa | 64-14379 |
| Miriam Hany | 64-3406 |
| Maria Cherif | 64-1062 |
