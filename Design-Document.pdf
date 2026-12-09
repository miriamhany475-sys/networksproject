# Oral defense guide

The TA can ask **any member** to find code (≈30 s) and explain it (1 minute). The course allows AI help but
expects each of you to be the "lead designer" who can explain every part. Read this together, then each
person walks the others through their part **from the code**, not from this file.

## Suggested ownership (each member commits their own part)

| Member | Owns (folders) | Must be able to explain |
|---|---|---|
| 1 | `server/src/core/`, `server/src/storage/` | chat core, sessions, outbox/ack/dedup/cursor rules, SQLite schema, registration |
| 2 | `server/src/protocols/wcp-websocket.js`, `hcp-http-sse.js`, `client-web/js/transports/` | Protocol A vs B, framing, heartbeat, reconnect, Last-Event-ID |
| 3 | `client-web/` (UI, `main.js`, `p2p.js`, `bench.js`), `shared/e2e-core.js` | UI, E2E crypto, P2P signaling, benchmark panel |
| 4 | `client-cli/`, `shared/reliable-udp.js`, `tcp-raw.js`, `udp-reliable.js`, `client-native/`, `bench/`, `docs/` | UDP reliability, TCP framing, native app differences, performance results |

Commits count per member (−50 % if suspiciously fewer than teammates). Split the work so everyone
commits their part from their own GitHub account.

## Code map: "where is…?"

| The TA asks for… | Open | Look for |
|---|---|---|
| Where a message is routed/stored | `server/src/core/chat-service.js` | `handleSend()` → `store.insertMessage()` → `registry.sendToUser()` |
| No duplication | `server/src/storage/db.js` | `UNIQUE (sender_id, cmid)` and `insertMessage()` (`duplicate: true`) |
| Offline sync | `chat-service.js` | `syncSession(session, cursor)`; client `hello.cursor` in `ws-transport.js` |
| Outbox / resend (no loss) | `client-web/js/main.js` | `flushOutbox()`, `onAck()`, `RESEND_AFTER_MS` |
| Client de-duplication | `client-web/js/main.js` | `upsert()` using `keyOf(m)` = sender + cmid |
| Dead phone detection | `server/src/core/sessions.js` | reaper `setInterval` with `config.deadAfterMs`; `wcp-websocket.js` `ws.ping()` |
| Client reconnect | `client-web/js/transports/heartbeat.js` | `_tick()` → `onDead()`; `ws-transport.js` `_drop()` backoff |
| Protocol A framing | `server/src/protocols/wcp-websocket.js` | one `JSON.parse` per WebSocket message |
| Protocol B framing | `server/src/protocols/hcp-http-sse.js` | `writeEvent()` (`id:/event:/data:` + blank line) |
| Raw TCP framing | `server/src/protocols/frame-codec.js` | `encodeFrame()` 4-byte length, `FrameDecoder.push()` |
| UDP reliability | `shared/reliable-udp.js` | `send()` / `_pump()` window, `receive()` ack + dedup, `tick()` retransmit, `_sampleRtt()` |
| Metrics | `server/src/core/metrics.js` | `countIn/countOut`, 1-second `setInterval`, `snapshot()`; page `client-web/dashboard.html` |
| Password storage | `server/src/core/auth.js` | `hashAuthKey()` scrypt + salt, `timingSafeEqual` |
| E2E key derivation / encryption | `shared/e2e-core.js` | `deriveAccountKeys()`, `pairKey()`, `encryptDm()`, `decryptMessage()` |
| Groups | `server/src/http/rest-api.js` (`POST /api/groups`), `chat-service.js` `resolveTarget()` | members → recipients |
| P2P signaling | `client-web/js/p2p.js` | `PeerLink.start()`, `onSignal()`; server `handleSignal()` just relays |
| Native background handling | `client-native/src/wcp-client.js` | `AppState.addEventListener('change')` → `reconnectNow()` |

## Likely questions (short answers)

**Network / transport**
* *Why does the server listen on 0.0.0.0?* So it accepts connections on every interface, including the Wi-Fi/hotspot one the phones use (localhost would only accept the laptop itself).
* *How does a phone find the server?* It does not discover it: the server prints its LAN IP + QR; the phone opens `http://IP:3000`. The phone's IP/gateway come from the hotspot's DHCP.
* *What happens in the TCP handshake for a WebSocket?* SYN, SYN-ACK, ACK; then an HTTP `GET /wcp` with `Upgrade: websocket` and `Sec-WebSocket-Key`; the server answers `101 Switching Protocols` with `Sec-WebSocket-Accept`; after that both sides send WebSocket frames on the same TCP connection.
* *How do you serve many phones at once?* Node's event loop with non-blocking sockets: every socket's data triggers a callback; nothing waits on one client, so a silent phone does not block others.
* *Why setNoDelay?* Turns off Nagle's algorithm, which would hold small writes waiting to merge them → lower latency for short chat messages.
* *What happens when a phone goes into airplane mode?* No FIN is sent. The server sees no pong/ping for 6 s → removes the session (count −1). Messages to it are already in its inbox (`deliveries`); when it is back, the client's heartbeat/`online` event reconnects and `hello.cursor` brings every missed message.

**Application / protocols**
* *What is an application-layer protocol here?* The rules, message types, formats and fields we defined (the frames in `docs/PROTOCOLS.md`), carried on WebSocket (A) or on HTTP + SSE (B).
* *How do you guarantee correct encapsulation?* A: one JSON per WebSocket frame (length in the frame header). B: one SSE event per frame, JSON on one line (real newlines become `\n`). TCP: 4-byte length prefix. JSON escaping keeps quotes, backslashes, braces, pipes, Arabic, emoji.
* *Why can't two quick messages merge in TCP?* TCP is a byte stream, so they *can* arrive together: that's why we never rely on read boundaries but on message framing (WebSocket header or our length prefix) and the decoder buffers until a whole frame is there.
* *A vs B?* A: one full-duplex persistent connection, tiny headers, ordered acks. B: one HTTP request per sent message (headers each time) + a one-way SSE stream; resumes with `Last-Event-ID`; ~2.7× the latency and ~2.2× the bytes we measured.
* *How do you avoid duplicates if the client re-sends?* The server keys messages by (sender, cmid) with a UNIQUE constraint; the second send gets `ack dup:true` and nothing is delivered again. Clients also merge by sender+cmid.
* *How do you avoid loss?* Outbox until ack + store-before-ack + cursor sync on every reconnect.
* *What is the cursor?* The highest message id the device has seen. Message ids only increase, so "everything with id > cursor" is exactly what it missed.
* *What do the metrics measure?* Active sessions per protocol (from the session registry), frames and bytes in/out per second (counters sampled every second), average RTT reported by the clients' heartbeats, and server processing time per message.

**Features**
* *How is the password stored?* It is never sent. The phone derives authKey with PBKDF2 + HKDF; the server stores scrypt(authKey, random salt).
* *How does the key reach both phones?* It doesn't travel: each phone has an X25519 private key; they exchange only public keys (via the server) and each computes the same shared secret (Diffie-Hellman), then HKDF → AES-256-GCM key.
* *Why GCM?* Authenticated encryption: confidentiality + integrity (16-byte tag); AAD binds sender, recipient and id.
* *Why one ciphertext per group member?* There is no shared group key; each copy is encrypted under the sender↔member pair key.
* *How does UDP handle a lost message?* Sequence numbers + acks; the sender retransmits after the RTO (adaptive, doubling); the receiver acks duplicates but delivers each seq once, in order.
* *How did the P2P phones find each other?* Signaling: SDP offer/answer + ICE candidates relayed by our server; then ICE picks a direct address pair (host candidates on the LAN).
* *Web vs native difference?* Background behaviour (iOS suspends the native app → reconnect on resume), install/update model, no WebCrypto in React Native.

**Performance**
* *How did you measure latency?* Sender and receiver in one process (one clock) → exact one-way time; 200 sequential samples + 20 warm-up; avg/p50/p95. On phones: round trip ÷ 2 in the in-app Benchmark, because two phones' clocks are not synchronized.
* *Why is B slower?* Each message is a full HTTP request/response; posts are serialized to keep order; the ack and the stream are separate paths.
* *Why does fan-out grow with receivers?* One push per receiver, written one after another on a single thread.
