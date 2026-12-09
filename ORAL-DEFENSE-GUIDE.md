# Application-layer protocols

CSEN 503 Chat implements **two application-layer protocols** for the web app (rubric: "at least two
different application-layer protocols"), plus two raw-socket variants used by the *UDP vs TCP* feature.
All four carry the **same JSON frames**, so a WebSocket phone, an HTTP phone, a TCP terminal and a UDP
terminal can all chat with each other through one server core (`server/src/core/chat-service.js`).

| | Protocol A · **WCP/1** | Protocol B · **HCP/1** | TCP variant | UDP variant |
|---|---|---|---|---|
| Carried over | WebSocket (RFC 6455) on TCP | HTTP/1.1 requests + Server-Sent Events on TCP | raw TCP socket | raw UDP datagrams |
| Endpoint | `ws://<laptop>:3000/wcp` | `GET /hcp/stream`, `POST /hcp/*` on :3000 | `:5050` | `:5051` |
| Direction | full duplex, one connection | up = one request per frame, down = one long stream | full duplex | full duplex |
| Framing | one JSON object per WebSocket text frame | one SSE event per frame (`event:`/`id:`/`data:` + blank line) | 4-byte big-endian length + JSON | one JSON packet per datagram |
| Reliability | TCP | TCP | TCP | own ARQ: sequence numbers, acks, retransmission |
| Resume after offline | `hello.cursor` | `?cursor` + automatic `Last-Event-ID` | `hello.cursor` | `hello.cursor` |
| Code | `server/src/protocols/wcp-websocket.js`, `client-web/js/transports/ws-transport.js` | `server/src/protocols/hcp-http-sse.js`, `client-web/js/transports/hcp-transport.js` | `server/src/protocols/tcp-raw.js` | `server/src/protocols/udp-reliable.js`, `shared/reliable-udp.js` |

---

## 1. Common frames (the "vocabulary")

Every frame is a JSON object with a `type`. Text is UTF-8; JSON escaping means quotes, backslashes,
new lines, tabs, `|`, `{}` and Arabic text survive unchanged.

### Client → server

| type | fields | meaning / rules |
|---|---|---|
| `hello` | `v` (=1), `token`, `cursor`, `device` | First frame on A/TCP/UDP. `token` comes from `/api/login`. `cursor` = highest message id this device has already seen. Anything else before hello → `error no_hello`. |
| `send` | `cmid`, `to`, `body`, `enc?`, `eph?`, `x?` | Send a chat message. `cmid` = client message id (8–64 url-safe chars, random) – makes retries idempotent. `to` = `{"kind":"dm","id":"<username>"}` or `{"kind":"group","id":<groupId>}`. `body` = text (1–4000 chars), or `""` when `enc` is present. `eph:true` = relay live, do not store (benchmark only). |
| `receipt` | `ids` | "These message ids reached my phone" → server marks them delivered and tells the sender (✓✓). |
| `ping` | `t`, `rtt?` | Heartbeat every 2 s. `t` is echoed back. `rtt` = the client's last measured round trip (feeds the server's latency metric). |
| `signal` | `to`, `data` | WebRTC signaling for the P2P feature (SDP offer/answer, ICE candidates). Relayed live, never stored. |
| `bye` | – | Polite disconnect. |

### Server → client

| type | fields | meaning / rules |
|---|---|---|
| `welcome` | `v`, `sid`, `user`, `online`, `serverTime`, `heartbeatMs` | Hello accepted. `sid` = session id. `online` = users online now. |
| `sync` | `msgs`, `cursor`, `more` | Everything stored for this user with `id > cursor`, oldest first, in batches of 200 (`more:true` = another batch follows). Sent right after `welcome`. |
| `msg` | `m` | A live message (see message object below). |
| `ack` | `cmid`, `id`, `ts`, `dup?` | The server stored the message (`id` = global message id). `dup:true` = this `cmid` was already stored (a retry): nothing new was delivered. |
| `receipt` | `ids`, `by`, `at` | Your message(s) reached `by`'s phone. |
| `presence` | `user`, `online` | A user came online / went offline. |
| `group` / `user` | `group` / `user` | A group you are in was created / a new user registered. |
| `signal` | `from`, `data` | Relayed WebRTC signaling. |
| `pong` | `t`, `st` | Heartbeat answer. |
| `error` | `code`, `msg`, `cmid?` | e.g. `no_such_user`, `not_member`, `too_big`, `bad_cmid`, `unauthorized`. |

### Message object (`m`)

```json
{ "id": 42, "cmid": "Xk3_pq9LmN0aBcDe", "from": "mina", "to": {"kind": "dm", "id": "salma"},
  "body": "hi", "ts": 1765112345678, "via": "wcp", "rcpt": 1765112345900 }
```
Encrypted message: `"body": ""` and
`"enc": {"alg":"X25519+HKDF-SHA256/AES-256-GCM","v":1,"n":"<base64 nonce>","ct":"<base64 ciphertext+tag>"}`;
group messages use `"enc": {"alg":…, "per": {"<member>": {"n":…, "ct":…}, …}}` (one copy per member).

### Rules that give "no loss, no duplication, instant sync"
1. The client keeps every outgoing `send` in an **outbox** (saved on the phone) until it gets the `ack`;
   unacknowledged frames are re-sent after reconnecting or after 5 s.
2. The server stores the message **before** acknowledging it, and `UNIQUE(sender, cmid)` turns a re-send into
   `ack dup:true` instead of a second copy.
3. Every message has a global increasing `id`. Each device remembers its **cursor** (highest id seen) and
   sends it in `hello`; the server answers with every newer message (`sync`), then live ones. Clients also
   merge by `sender + cmid`, so a message seen twice is shown once.
4. Heartbeats: the client pings every 2 s and reconnects if nothing is heard for 5 s; the server drops a
   session silent for 6 s (airplane mode → the connection count drops in ≤ 7 s).

---

## 2. Protocol A: WCP/1 over WebSocket

```
phone                                   server
  | HTTP GET /wcp  Upgrade: websocket  →  |   (TCP 3-way handshake + HTTP upgrade, once)
  | ← 101 Switching Protocols            |
  | {"type":"hello","token":…,"cursor":40}→|
  | ← {"type":"welcome","sid":"9f2c…"}    |
  | ← {"type":"sync","msgs":[#41,#42],…}  |   missed messages
  | {"type":"send","cmid":"a1…","to":…}  →|
  | ← {"type":"ack","cmid":"a1…","id":43} |
  | ← {"type":"msg","m":{…}}              |   pushed the moment someone writes
  | {"type":"ping","t":…} / ← pong        |   every 2 s (+ WebSocket ping/pong control frames)
```
* **Framing:** WebSocket already delimits messages (FIN bit, opcode, payload length, client masking), so one
  JSON object = one frame. Two quick messages can never merge.
* **Ordering:** one TCP connection, so frames arrive in the order they were sent. That is why an `ack`
  may advance the client's cursor.
* **Overhead:** 2–14 bytes of frame header per message after the one-time upgrade.

## 3. Protocol B: HCP/1 over HTTP + Server-Sent Events

```
phone                                         server
  | GET /hcp/stream?token=…&cursor=40          →|   one long-lived response (text/event-stream)
  | ← retry: 1000                               |
  | ← event: welcome / data: {"sid":"…"}        |
  | ← id: 41 / event: msg / data: {…}           |   each stored message = one event with an id
  | ← event: sync / data: {"cursor":42,…}       |
  | POST /hcp/messages  Authorization: Bearer …→|   one HTTP request per message
  |   X-Session-Id: <sid>  {"cmid":…,"to":…}    |
  | ← 200 {"type":"ack","id":43}                |   ack in the HTTP response
  | ← id: 43 / event: msg / data: {…}           |   own message echoed on the stream (keeps ids exact)
  | POST /hcp/ping {"t":…} → 200 {"type":"pong"}|   heartbeat every 2 s
  | ← event: hb                                 |   server heartbeat every 2 s
```
* **Framing:** SSE is line-based; an event ends with an empty line. Every frame is JSON on **one** `data:`
  line: JSON turns a real new line into `\n`, so message text can never end an event early.
* **Resume:** the `id:` field makes the browser send `Last-Event-ID` when it reconnects; the server
  replays from `max(cursor, Last-Event-ID)`.
* **Ordering:** each POST may use a different TCP connection, so the client sends chat POSTs one after
  another; and since the `ack` (POST response) and the stream are different connections, the server also
  pushes the sender's own message on the stream so the stream's ids stay gap-free.
* **Overhead:** ~200–400 bytes of HTTP headers per sent message; one request/response round trip each.

## 4. A vs B: the differences

| | A · WebSocket | B · HTTP + SSE |
|---|---|---|
| Model | one persistent full-duplex channel | request/response upstream + one-way push stream downstream |
| Connections | 1 TCP connection | 1 stream + short requests (keep-alive) |
| Per-message overhead | tiny frame header | full HTTP request headers + response |
| Ack path | same channel, ordered | HTTP response, separate from the stream |
| Offline resume | `cursor` in `hello` | `cursor` + standard `Last-Event-ID` |
| Works through | anything that allows WebSocket upgrade | any plain HTTP proxy/firewall |
| Measured | see `bench/results/latest.md` (lower latency, ~4–5× fewer bytes) | higher latency per send, more bytes |

## 5. Raw TCP and UDP variants (feature "UDP vs TCP")

* **TCP:** `[uint32 big-endian length][JSON frame]`. The decoder buffers bytes until a full frame is
  available (`server/src/protocols/frame-codec.js`), which solves TCP's "byte stream, no message boundaries".
* **UDP:** each datagram is one packet: data `{"t":"d","c":<conn>,"s":<seq>,"f":<frame>}`,
  ack `{"t":"a","c":<conn>,"s":<seq>}`, reset `{"t":"r"}`. The sender keeps unacked packets and retransmits
  after the RTO (starts at 300 ms, adapts like TCP: `srtt + 4·rttvar`, doubles on every retry, max 3 s).
  The receiver acks every data packet (even duplicates), drops seqs it already delivered, and buffers
  early ones until the gap is filled → in-order, exactly-once delivery. A client silent for 7 s, or told
  `reset`, sends a new `hello` with its cursor (new connection id) and re-sends what was never acked.
