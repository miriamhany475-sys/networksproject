# Additional features: all six are implemented

The rubric grades **two** features (3 checks each). The design document presents **F1 Registration &
persistent storage** and **F2 End-to-end encryption** as the graded pair, because both are deterministic to
demo and they share one design (keys derived from the password). Any other pair can be swapped in: each
feature below has its *what / how / limits* text ready, plus exactly how to pass the TA's three checks.

---

## 1. Registration and persistent storage (graded in the PDF)
**What:** sign up / log in, full history on any device, nothing lost when the server restarts.

**How**
* Client: `PBKDF2-SHA256(password, "csen503-chat|v1|"+username, 50 000)` → `HKDF("csen503 auth")` = **authKey**,
  sent instead of the password (`shared/e2e-core.js → deriveAccountKeys`).
* Server: `scrypt(authKey, 16-byte random salt)` stored in `users.pass_hash` (`server/src/core/auth.js`); login
  compares with `timingSafeEqual`; same error for unknown user and wrong password.
* Storage: SQLite through Node's built-in `node:sqlite`, WAL journal (`server/src/storage/db.js`).
  `messages` (one row per message) + `deliveries` (one row per recipient = everyone's inbox).
  The row is committed **before** the `ack` goes out.
* History: a new device logs in with `cursor = 0`, so `sync` sends everything in `deliveries` for that user.

**Limits:** no password reset/change; tokens last until logout; one server process, no backup/replication.

**TA checks → how to pass**
1. Register → log in → wrong password ⇒ "Wrong username or password". Show `sqlite3 server/data/chat.db "select username, pass_hash from users"` (hash, not password).
2. Log in on a second phone/laptop browser ⇒ full history appears (decrypted too).
3. `Ctrl+C` the server, `npm start` again ⇒ every message still there (tested in `npm test`).

## 2. Symmetric end-to-end encryption (graded in the PDF)
**What:** phones show plaintext, the server only sees ciphertext. Lock button in each chat's top bar (on by default).

**How**
* From the same PBKDF2 output: `HKDF("csen503 x25519")` = X25519 **private key** (never leaves the phone);
  the **public key** is uploaded at sign-up.
* Key agreement (Diffie-Hellman): both phones compute `X25519(myPriv, theirPub)` → the same shared secret →
  `HKDF(salt = "alice|bob", "csen503 dm v1")` = 256-bit **AES-GCM** key. Nothing secret is ever sent.
* Each message: random 12-byte nonce, AES-256-GCM, AAD = `dm|from|to|cmid` (server cannot swap/replay;
  any change breaks the 16-byte tag). Envelope: `{"alg","v","n","ct"}`; `body` is `""`.
* Groups: one ciphertext per member under each pair key (`enc.per[member]`).
* Libraries: `@noble/curves` (X25519), `@noble/ciphers` (AES-GCM), `@noble/hashes` (PBKDF2/HKDF/SHA-256),
  audited, standard. On https pages PBKDF2 uses the browser's native WebCrypto (same result, faster).

**Limits:** no forward secrecy (a stolen password decrypts the past); public keys are trusted on first use
(compare the fingerprint in Settings); metadata (who/when/size) visible to the server; decrypted text is
not saved on the phone but is held in memory while the app is open.

**TA checks → how to pass**
1. Open `http://<laptop>:3000/dashboard` (or the terminal): every message line shows `CIPHERTEXT "…"`.
2. Explain: public keys go through the server, private keys never do, both phones derive the same key with X25519 + HKDF.
3. "X25519 key agreement + HKDF-SHA256 + AES-256-GCM from the noble libraries".

## 3. Group chat
**What:** groups of any size; offline members get missed group messages exactly once; group messages never
appear in one-to-one chats.

**How:** `chat_groups` + `group_members`; a group message is **one** `messages` row with `kind='group'`
and **one `deliveries` row per member**; offline members receive it through the normal cursor `sync`.
Clients file messages by conversation key (`g:<id>` vs `dm:<user>`), so a group message can never land in a DM.
Non-members get `error not_member`.

**Limits:** no leaving/adding members after creation, no admins; E2E groups re-encrypt per member (cost grows linearly).

**TA checks:** create a 3-member group (new group button next to "Chats") and send; airplane-mode one member, send, bring it back
(arrives once); open the DMs → no group messages there.

## 4. Web vs native client
**What:** `client-native/` is a React Native app (Expo) that chats with the web app through the same server
(Protocol A). Same core: login/sign-up, DMs, groups, E2E, offline outbox + sync, receipts.

**How:** shares `shared/e2e-core.js`; `expo-crypto` supplies secure random numbers; `AsyncStorage` keeps
the session and history; `AppState` listener reconnects as soon as the app returns to the foreground.

**Real differences to explain:**
* **Background:** when the web app's tab is hidden, the browser throttles its JavaScript but its network
  stack still answers WebSocket ping frames for a while. A native app sent to the background is suspended
  by iOS within seconds (Android may keep it longer, then kill it) → the socket dies. On return the app's
  `AppState` handler reconnects at once and syncs with its cursor.
* **Installation/updates:** web = open a URL, always latest; native = install (Expo Go / build), native widgets.
* **Crypto:** web uses WebCrypto on https; native has no WebCrypto → pure-JS PBKDF2 (slower login).
* **Storage:** localStorage (≈5 MB, can be cleared by the browser) vs AsyncStorage (app sandbox).

**Run:** see README → "Native app". **Limit:** no P2P or benchmark panel in the native app.

## 5. UDP vs TCP (advanced)
**What:** a terminal client chats over **raw TCP** or **raw UDP** with the phones.
`npm run cli -- --transport udp --host <laptop-IP> --user mina` (add `--loss 0.2` to simulate 20 % loss).

**How (UDP reliability scheme, `shared/reliable-udp.js`):** sequence number per packet, receiver acks every
packet (also duplicates), sender retransmits after an adaptive RTO (srtt + 4·rttvar, doubling, max 3 s),
receiver drops seqs it already delivered and buffers early ones (in-order, exactly once), sliding window of
32 packets (flow control). A client silent for 7 s, or told `{"t":"r"}`, sends a new `hello` with its cursor
and re-sends unacked messages; the server's `cmid` de-duplication makes that safe. TCP side: length-prefixed
frames, the kernel does all of that for us.

**Limits:** no congestion control beyond the window; sync history is packed into ≤ ~1 KB datagrams; message
size bounded by the datagram (~60 KB); browsers cannot use it (no raw sockets in JS).

**Comparison:** `npm run bench` → table 4 (TCP vs UDP at 0/10/25 % loss).

## 6. Peer-to-peer (advanced)
**What:** tap the P2P button (two arrows) in a one-to-one chat's top bar: messages go phone → phone over a WebRTC data channel.

**How:** signaling (SDP offer/answer + ICE candidates) is relayed by the server as `signal` frames; that is
how the phones **find each other**. The user whose name sorts first makes the offer (no glare). Then
messages flow on the data channel (SCTP/DTLS/UDP, encrypted by WebRTC). Unacked P2P messages stay in the
sender's queue (saved on the phone) and are re-sent when the link is back; the receiver ignores ids it already has.

**Proof the server is not involved:** the banner shows the direct route (`you 192.168.x.a ⇄ peer 192.168.x.b
(host)`), the server log shows only `[p2p] signaling` lines and no message lines, and you can even stop the
server (`Ctrl+C`) and keep chatting.

**Limits / tips:** both peers must be online at the same time; on hotspots Chrome may hide local IPs behind
`.local` names: open the **https** address and tap ⋮ → Settings → "Allow local-network P2P" (grants mic permission
once, which reveals LAN candidates), or enable the STUN option if the hotspot has internet; hotspots with
"client isolation" block P2P entirely. Not available in the native app.
