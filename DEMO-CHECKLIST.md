<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>CSEN 503 Chat · Design Document</title>
<!--
  HOW TO EXPORT THE PDF (3 pages, A4):
  1. npm start, then open http://localhost:3000/report in Chrome
     (numbers in the performance tables are filled in from bench/results/latest.json; run `npm run bench` first)
  2. Print (Cmd/Ctrl+P) → Destination "Save as PDF", Paper A4, Margins "Default", Scale 100 %, "Background graphics" on
  3. Save as docs/Design-Document.pdf and commit it.
-->
<style>
  @page { size: A4; margin: 13mm 14mm 13mm 14mm; }
  * { box-sizing: border-box; }
  body { font-family: "Helvetica Neue", Arial, sans-serif; font-size: 11pt; line-height: 1.22; color: #2b1024; margin: 0; }
  h1 { font-size: 12pt; margin: 0; color: #c2256b; }
  .sub { font-size: 11pt; color: #6d3a5c; margin: 1pt 0 4pt; }
  h2 { font-size: 12pt; margin: 6pt 0 2pt; color: #c2256b; border-bottom: 1.2pt solid #f6c5dc; padding-bottom: 1pt; break-after: avoid; }
  h3 { font-size: 11pt; margin: 4pt 0 1pt; color: #7a1f4d; break-after: avoid; }
  ul { margin: 1pt 0 2pt; padding-left: 13pt; }
  li { margin: 0.6pt 0; }
  li > ul { margin: 0; }
  code { font-family: Menlo, Consolas, monospace; font-size: 11pt; background: #fff0f7; padding: 0 1.5pt; border-radius: 2pt; }
  table { border-collapse: collapse; width: 100%; margin: 2pt 0 3pt; font-size: 11pt; break-inside: avoid; }
  tr { break-inside: avoid; }
  th, td { border: 0.6pt solid #f1c6da; padding: 0.6pt 3pt; text-align: left; vertical-align: top; }
  th { background: #ffe4f1; }
  td.n { text-align: right; font-variant-numeric: tabular-nums; }
  .two { display: grid; grid-template-columns: 1fr 1fr; gap: 0 10pt; }
  .note { color: #6d3a5c; }
  b { color: #5b1a43; }
  @media screen { body { max-width: 210mm; margin: 20px auto; padding: 0 14mm; background: #fff; } html { background: #fbe7f1; } }
</style>
</head>
<body>

<h1>CSEN 503 Chat: Real-Time Client-Server Messaging System</h1>
<div class="sub">CSEN 503 · Winter 2026 · Team: <i>[names &amp; IDs]</i> · Repo: <i>[GitHub link]</i> · Server: Node.js laptop · Clients: 4 phones (web app), native app, terminal</div>

<h2>1. Architecture and design decisions per layer</h2>
<ul>
    <li><b>Network/Link:</b> laptop = server, phones = clients on the same Wi-Fi or hotspot. The server listens on <code>0.0.0.0</code>, prints its LAN IPv4 URL and a QR code (terminal + dashboard), so a phone joins by scanning/typing <code>http://&lt;laptop-IP&gt;:3000</code>. No config is edited on phones. Nearby phones can also link directly (WebRTC P2P). Link layer: Wi-Fi (IEEE 802.11); the router or hotspot assigns IP addresses by DHCP.</li>
  <li><b>Transport:</b> TCP for Protocols A and B (WebSocket, HTTP); extra raw TCP (:5050) and raw UDP (:5051) sockets for the UDP-vs-TCP feature. Nagle is off (<code>setNoDelay</code>) so small chat frames leave at once. One event loop with non-blocking sockets serves every client concurrently: a silent or joining phone never delays others.</li>
  <li><b>Application:</b> all protocols decode into the same JSON frames and call one protocol-independent core (<code>server/src/core/chat-service.js</code>): validation → store (SQLite) → fan-out to every live session of every recipient → <code>ack</code>. Live metrics at <code>/dashboard</code>: active connections per protocol, messages/s and bytes/s in/out, average RTT, server processing time, live sessions and the server's own log.</li>
  <li><b>No loss / no duplication / instant sync (one rule set for every protocol):</b>
    <ul>
      <li>Sender keeps each message in a saved <b>outbox</b> until its <code>ack</code>; re-sends after reconnect or 5 s.</li>
      <li>Server stores before acking; <code>UNIQUE(sender, cmid)</code> turns a re-send into <code>ack dup:true</code>, never a second copy.</li>
      <li>Every message gets a global increasing <code>id</code>. A device sends its <b>cursor</b> (highest id seen) when it connects and receives everything newer (<code>sync</code>), then live pushes. Clients also merge by <code>sender+cmid</code>.</li>
      <li>Heartbeat every 2 s both ways: client reconnects after 5 s of silence (also on the phone's <code>online</code> event); the server drops a session silent for 6 s, so a vanished phone leaves the count in ≤ 7 s and the others are untouched.</li>
    </ul></li>
</ul>

<svg viewBox="0 0 680 150" style="width:100%;display:block;margin:3pt 0 1pt" font-family="Helvetica Neue, Arial, sans-serif" font-size="15" fill="#2b1024" role="img" aria-label="Architecture: clients connect to the laptop server through four protocols">
  <defs><marker id="ar" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#c2256b"/></marker></defs>
  <g stroke="#e0367f" stroke-width="1.5" fill="#fff0f7">
    <rect x="1" y="2" width="205" height="56" rx="10"/><rect x="1" y="66" width="205" height="36" rx="10"/><rect x="1" y="110" width="205" height="36" rx="10"/>
    <rect x="440" y="2" width="238" height="144" rx="12" fill="#ffe4f1"/>
  </g>
  <text x="12" y="24" font-weight="700">4 phones · web app</text>
  <text x="12" y="47" fill="#6d3a5c">⇄ P2P (WebRTC)</text>
  <text x="12" y="89" font-weight="700">native app (Expo)</text>
  <text x="12" y="133" font-weight="700">terminal client</text>
  <text x="452" y="24" font-weight="700">Laptop server (Node.js)</text>
  <text x="452" y="50">adapters: A · B · TCP · UDP</text>
  <text x="452" y="74">chat core: store → fan-out</text>
  <text x="452" y="98">SQLite (WAL) · sessions</text>
  <text x="452" y="122">/dashboard live metrics</text>
  <g stroke="#c2256b" stroke-width="1.6" fill="none">
    <line x1="208" y1="22" x2="436" y2="22" marker-end="url(#ar)" marker-start="url(#ar)"/>
    <line x1="208" y1="42" x2="436" y2="42" marker-end="url(#ar)" marker-start="url(#ar)" stroke-dasharray="5 3"/>
    <line x1="208" y1="84" x2="436" y2="84" marker-end="url(#ar)" marker-start="url(#ar)"/>
    <line x1="208" y1="128" x2="436" y2="128" marker-end="url(#ar)" marker-start="url(#ar)"/>
  </g>
  <text x="322" y="17" text-anchor="middle" fill="#7a1f4d">A: WebSocket /wcp</text>
  <text x="322" y="58" text-anchor="middle" fill="#7a1f4d">B: HTTP POST + SSE /hcp</text>
  <text x="322" y="79" text-anchor="middle" fill="#7a1f4d">A: WebSocket</text>
  <text x="322" y="123" text-anchor="middle" fill="#7a1f4d">raw TCP :5050 / UDP :5051</text>
</svg>
<h2>2. Protocol A: WCP/1 (custom JSON over WebSocket)</h2>
<ul>
  <li><b>Transport and framing:</b> one long-lived full-duplex connection (<code>ws://host:3000/wcp</code>, HTTP Upgrade once). <b>One JSON object per WebSocket text frame</b>: the frame header carries the length, so messages are never merged or split. JSON escaping keeps Arabic, quotes, braces, <code>|</code>, backslashes and literal <code>\n</code>/<code>\t</code> exact.</li>
</ul>
<table style="break-inside:auto">
  <thead><tr><th style="width:17%">Type (dir.)</th><th style="width:38%">Fields</th><th>Meaning / rule</th></tr></thead>
  <tr><td><code>hello</code> C→S</td><td><code>v, token, cursor, device</code></td><td>Must be first; token from login; cursor = last id this device saw.</td></tr>
  <tr><td><code>welcome</code> S→C</td><td><code>sid, user, online[], heartbeatMs</code></td><td>Session accepted, followed by <code>sync</code>.</td></tr>
  <tr><td><code>sync</code> S→C</td><td><code>msgs[], cursor, more</code></td><td>All stored messages with id &gt; cursor, oldest first, batches of 200.</td></tr>
  <tr><td><code>send</code> C→S</td><td><code>cmid, to{kind:dm|group, id}, body, enc?</code></td><td>cmid = random client id (retry-safe); body 1–4000 chars, or "" if <code>enc</code>.</td></tr>
  <tr><td><code>ack</code> S→C</td><td><code>cmid, id, ts, dup?</code></td><td>Stored with global <code>id</code>; dup = already stored earlier.</td></tr>
  <tr><td><code>msg</code> S→C</td><td><code>m{id, cmid, from, to, body, enc?, ts, via}</code></td><td>Live delivery to each session of each recipient.</td></tr>
  <tr><td><code>receipt</code> both</td><td><code>ids[]</code> / <code>ids[], by</code></td><td>Recipient confirms arrival → sender sees ✓✓.</td></tr>
  <tr><td><code>ping/pong</code></td><td><code>t, rtt?</code></td><td>Heartbeat every 2 s; reported RTT feeds the server's latency metric.</td></tr>
  <tr><td><code>presence, error</code></td><td><code>user, online</code> / <code>code, msg, cmid?</code></td><td>Online state; errors such as <code>not_member</code>, <code>too_big</code>.</td></tr>
    <tr><td><code>signal</code> both</td><td><code>to, data</code> / <code>from, data</code></td><td>P2P setup data, not stored.</td></tr>
  <tr><td><code>bye</code> C→S</td><td>none</td><td>Polite disconnect.</td></tr>
  <tr><td><code>group, user</code> S→C</td><td><code>group</code> / <code>user</code></td><td>New group / newly registered user.</td></tr>
</table>
<p><b>Fields:</b> v = version; token = login proof; cursor = last id seen; device = client device; sid = session id; user = username/account; online = online users; heartbeatMs = ping interval; serverTime/st = server time; msgs = messages; more = more batches; id = message id; cmid = client message id; to/from = recipient/sender; kind = dm or group; body = text; enc = encrypted data; ts = timestamp; via = protocol; m = message; dup = already stored; ids = message ids; by = recipient; at = receipt time; t = ping time; rtt = round-trip time; data = signaling data; code/msg = error code/text.</p>

<h2>3. Protocol B: HCP/1 (HTTP requests up + Server-Sent Events down)</h2>
<ul>
  <li><b>Down:</b> <code>GET /hcp/stream?token&amp;cursor</code> stays open as <code>text/event-stream</code>; each server frame is one event <code>id: &lt;msg id&gt;</code> / <code>event: &lt;type&gt;</code> / <code>data: &lt;JSON on one line&gt;</code> + blank line. A real new line inside a message is escaped by JSON, so it can never end an event early.</li>
  <li><b>Up:</b> one HTTP request per frame: <code>POST /hcp/messages</code> (send → <code>ack</code> in the response), <code>/hcp/receipts</code>, <code>/hcp/ping</code>, <code>/hcp/signal</code>; headers <code>Authorization: Bearer</code> and <code>X-Session-Id</code>.</li>
  <li><b>Rules:</b> same frames and fields as A. On reconnect the browser sends <code>Last-Event-ID</code>; the server replays from max(cursor, Last-Event-ID). Sends are posted one after another (requests on different connections could overtake each other), and the sender's own message is echoed on its stream so stream ids stay gap-free.</li>
    <li><b>JSON bodies:</b> messages {cmid, to, body, enc?}; receipts {ids}; ping {t, rtt?}; signal {to, data}.</li>
</ul>
<h3>Difference between A and B</h3>
<ul>
  <li><b>Channel:</b> A = one persistent full-duplex channel. B = request/response upstream + a separate one-way push stream: half-duplex per request, two paths that are not ordered with each other.</li>
  <li><b>Cost:</b> A adds 2–14 header bytes per frame; B adds a full HTTP request + response per message (~2.2× the bytes and ~2.7× the latency we measured, §5).</li>
  <li><b>Resume:</b> A uses our <code>cursor</code> in hello; B uses the SSE standard <code>Last-Event-ID</code>. B works through any plain-HTTP proxy; A needs the Upgrade to be allowed.</li>
  <li>Both can run at the same time (switch per phone in Settings); phones on A and B chat with each other.</li>
</ul>

<h2>4. Additional features (graded: F1 and F2)</h2>
<h3>F1 · User registration and persistent storage</h3>
<ul>
  <li><b>What:</b> sign up / log in; the full history appears on any device; nothing accepted is lost when the server restarts.</li>
  <li><b>How (main decision):</b> the password never leaves the phone. Client runs PBKDF2-SHA256 (50 000 rounds, salt = username) → HKDF → <code>authKey</code>, sent instead of the password; the server stores <code>scrypt(authKey, random salt)</code>. SQLite (<code>node:sqlite</code>, WAL) with tables <code>users, sessions, chat_groups, group_members, messages, deliveries</code>; one <code>deliveries</code> row per recipient is each user's inbox. A message is written to disk before it is acked; a new device logs in with cursor 0 and receives everything via <code>sync</code>.</li>
  <li><b>Limits:</b> no password reset or change (it would also change the E2E keys); a session token stays valid until logout; one server, no replication or backup.</li>
</ul>
<h3>F2 · Symmetric end-to-end encryption</h3>
<ul>
  <li><b>What:</b> phones show plaintext; the server (logs, dashboard, database) only ever sees ciphertext (lock button per chat).</li>
  <li><b>How the key reaches both phones without passing through the server:</b> each user's X25519 key pair is derived from the same PBKDF2 output with a different HKDF label (private key stays on the phone, public key is uploaded). Both phones compute <code>X25519(myPriv, theirPub)</code> (Diffie-Hellman) → HKDF → the same 256-bit <b>AES-256-GCM</b> key. Each message has a random 96-bit nonce; AAD binds sender, recipient and cmid, so tampering or swapping fails. Groups: one ciphertext per member. Libraries: audited <code>@noble/curves</code>, <code>@noble/ciphers</code>, <code>@noble/hashes</code>.</li>
  <li><b>Limits:</b> no forward secrecy (a stolen password opens past messages); public keys are trusted on first use (fingerprint shown to compare); metadata (who, when, size) stays visible to the server. Over plain HTTP, a captured authKey or session token can be reused.</li>

</ul>
<p class="note" style="margin:1pt 0">Also implemented (not graded): <b>group chat</b> (one stored copy, one delivery row per member), <b>P2P</b> (WebRTC data channel, server only relays signaling; queued until the peer is back), <b>UDP vs TCP</b> (terminal client, own ARQ: seq/ack/RTO/window), <b>native app</b> (React Native/Expo, Protocol A). Details: <code>docs/FEATURES.md</code>.</p>

<h2>5. Performance evaluation</h2>
<ul>
  <li><b>Setup:</b> <code>npm run bench</code>: real sockets, sender and receiver in one process (one clock → exact one-way latency), server on the same machine (loopback, no Wi-Fi distance) to isolate protocol cost. <span data-meta>Measured 2026-12-07 on Intel Xeon 2.30GHz, linux, Node v22.23.5.</span> 100-byte messages unless stated; <span data-n>200</span> sequential samples per row (+20 warm-up). Wi-Fi distance and phone-to-phone results are measured with the app's Benchmark panel.</li>
</ul>
<div class="two">
<div>
<h3>M1 · Latency and overhead per protocol (2 clients)</h3>
<table id="t-proto">
  <tr><th>Protocol</th><th>avg ms</th><th>p95 ms</th><th>bytes/msg</th><th>burst msg/s</th></tr>
  <tr><td>A WebSocket</td><td class="n" data-k="protocols.0.avg">0.50</td><td class="n" data-k="protocols.0.p95">0.68</td><td class="n" data-k="protocols.0.bytesPerMsg">504</td><td class="n" data-k="protocols.0.burstMsgsPerSec">8109</td></tr>
  <tr><td>B HTTP+SSE</td><td class="n" data-k="protocols.1.avg">1.34</td><td class="n" data-k="protocols.1.p95">2.15</td><td class="n" data-k="protocols.1.bytesPerMsg">1108</td><td class="n" data-k="protocols.1.burstMsgsPerSec">672</td></tr>
  <tr><td>raw TCP</td><td class="n" data-k="protocols.2.avg">0.46</td><td class="n" data-k="protocols.2.p95">0.63</td><td class="n" data-k="protocols.2.bytesPerMsg">519</td><td class="n" data-k="protocols.2.burstMsgsPerSec">6379</td></tr>
  <tr><td>raw UDP</td><td class="n" data-k="protocols.3.avg">0.42</td><td class="n" data-k="protocols.3.p95">0.53</td><td class="n" data-k="protocols.3.bytesPerMsg">715</td><td class="n" data-k="protocols.3.burstMsgsPerSec">3968</td></tr>
</table>
</div>
<div>
<h3>M2 · Scalability: group fan-out (WebSocket)</h3>
<table id="t-scale">
  <tr><th>Receivers</th><th>avg ms</th><th>p95 ms</th><th>last receiver avg</th></tr>
  <tr><td>1</td><td class="n" data-k="scalability.0.avgMs">0.59</td><td class="n" data-k="scalability.0.p95Ms">0.80</td><td class="n" data-k="scalability.0.lastReceiverAvgMs">0.59</td></tr>
  <tr><td>10</td><td class="n" data-k="scalability.2.avgMs">0.87</td><td class="n" data-k="scalability.2.p95Ms">1.38</td><td class="n" data-k="scalability.2.lastReceiverAvgMs">0.95</td></tr>
  <tr><td>50</td><td class="n" data-k="scalability.4.avgMs">1.01</td><td class="n" data-k="scalability.4.p95Ms">2.04</td><td class="n" data-k="scalability.4.lastReceiverAvgMs">1.29</td></tr>
  <tr><td>100</td><td class="n" data-k="scalability.5.avgMs">1.78</td><td class="n" data-k="scalability.5.p95Ms">2.71</td><td class="n" data-k="scalability.5.lastReceiverAvgMs">2.40</td></tr>
</table>
</div>
</div>
<ul>
  <li><b>M1 explained:</b> B is slower and heavier because every message is a full HTTP request/response (headers, separate path for the ack and the stream echo), and its posts must be serialized. In a burst, A pipelines frames on one connection, so it moves about 12× more messages/s. Raw TCP ≈ A (same transport, 4-byte length header). UDP is about as fast as TCP when nothing is lost (no handshake, but our own acks add bytes).</li>
  <li><b>M2 explained:</b> fan-out is one stored copy plus one push per receiver on the single event loop, so time grows slowly (≈ +1.2 ms from 1 to 100 receivers). The last receiver waits longest because pushes are written one after another.</li>
</ul>
<h3>M3 · Additional-functionality comparison: encrypted vs unencrypted (WebSocket)</h3>
<table id="t-enc">
  <tr><th>Message</th><th>plain avg / p95 ms</th><th>E2E avg / p95 ms</th><th>plain bytes</th><th>E2E bytes</th><th>encrypt time</th></tr>
  <tr><td>100 B</td><td class="n"><span data-k="encryption.0.plainAvgMs">0.43</span> / <span data-k="encryption.0.plainP95Ms">0.57</span></td><td class="n"><span data-k="encryption.0.e2eAvgMs">0.90</span> / <span data-k="encryption.0.e2eP95Ms">1.74</span></td><td class="n" data-k="encryption.0.plainBytes">111</td><td class="n" data-k="encryption.0.e2eBytes">251</td><td class="n"><span data-k="encryption.0.encryptMicros">60</span> µs</td></tr>
  <tr><td>1000 B</td><td class="n"><span data-k="encryption.1.plainAvgMs">0.58</span> / <span data-k="encryption.1.plainP95Ms">0.77</span></td><td class="n"><span data-k="encryption.1.e2eAvgMs">0.89</span> / <span data-k="encryption.1.e2eP95Ms">1.13</span></td><td class="n" data-k="encryption.1.plainBytes">1011</td><td class="n" data-k="encryption.1.e2eBytes">1451</td><td class="n"><span data-k="encryption.1.encryptMicros">66</span> µs</td></tr>
</table>
<ul>
  <li><b>M3 explained:</b> encryption adds a fixed cost of about 0.3–0.5 ms (AES-GCM in JavaScript on send, decrypt on receive; the X25519 key is cached per chat) and bytes: ~107 fixed (nonce, 16-byte tag, algorithm label) plus Base64's +33 % on the ciphertext (+140 B at 100 B, +440 B at 1000 B). The latency cost barely grows with size, so it matters less for longer messages. Group encryption costs one ciphertext per member (<span data-k="groupEncrypt10MembersMicros">375</span> µs for 10 members).</li>
  <li><b>UDP vs TCP under loss</b> (<code>bench/results/latest.md</code>): with 10 % / 25 % simulated loss UDP still lost 0 messages; median stays ≈ 0.6 ms, but p95 rises to <span data-k="udpVsTcp.2.p95">180</span> / <span data-k="udpVsTcp.3.p95">474</span> ms because a lost packet waits one RTO before it is re-sent.</li>
</ul>

<script>
  // When opened through the server (/report), fill the tables with the latest `npm run bench` results.
  fetch('/report/bench.json').then((r) => (r.ok ? r.json() : null)).then((b) => {
    if (!b) return;
    const get = (path) => path.split('.').reduce((o, k) => (o == null ? o : o[k]), path.startsWith('groupEncrypt') ? b : b.tables);
    document.querySelectorAll('[data-k]').forEach((el) => {
      const v = get(el.dataset.k);
      if (v != null) el.textContent = typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(2) : v;
    });
    const m = b.meta;
    document.querySelector('[data-meta]').textContent = `Measured ${m.date.slice(0, 10)} on ${m.cpu.replace(/\(R\)|\(TM\)/g, '')}, ${m.platform.split(' ')[0]}, Node ${m.node}.`;
    document.querySelector('[data-n]').textContent = m.n;
  }).catch(() => {});
</script>
</body>
</html>
