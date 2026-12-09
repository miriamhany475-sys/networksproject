# Demo checklist (5-minute live demo)

## The day before (same laptop, phones and hotspot as on the day)
- [ ] `npm install` then `npm test` → **20/20 passed**.
- [ ] `npm run reset-db` (clean database), `npm start`.
- [ ] macOS asks "Do you want the application node to accept incoming network connections?" → **Allow**.
- [ ] Every phone: **screen auto-lock = 10 minutes** (rubric!).
- [ ] Every phone opens the URL/QR from the terminal and **creates its account**. Each phone can message every other.
- [ ] Hotspot client isolation test: if phones cannot open the URL, use another hotspot/router (iPhone "Personal Hotspot" usually works; some Android hotspots isolate clients).
- [ ] P2P (only if you present it): open the **https** URL, tap "Proceed", ⋮ → Settings → "Allow local-network P2P", then tap the P2P button (two arrows) in a chat between two phones.
- [ ] Run ⋮ → Settings → Benchmark on the phones (near/far) and paste the table into the README.
- [ ] Laptop: open `http://localhost:3000/dashboard` in a big window.

## During the slot (order follows the rubric)
| # | Rubric item | Do this |
|---|---|---|
| 1 | Clients connect | Everyone opens the URL (already logged in). Dashboard: active connections = 4. One phone closes the tab and reopens → back in the count. |
| 2 | Simultaneous connections | All 4 shown on the dashboard. A stays silent, B → C works. Open the URL on the laptop browser while B/C chat. A and B send at the same moment. |
| 3 | Bi-directional | Circle A→B→C→D→A; then a short back-and-forth; show a third phone did not get it. |
| 4 | Encapsulation | TA types the special message (Arabic, quotes, `{}`, `|`, `\`, literal `\n` `\t`, multi-line) → arrives exactly. Then 5 quick messages → 5 separate bubbles. |
| 5 | Offline sync / no loss / no dup | B airplane mode → A sends 1, 2, 3 → B network on (don't touch the app) → 1, 2, 3 appear by themselves, once each. A's ticks go from clock/one tick to two pink ticks. |
| 6 | Metrics | Dashboard tiles: connections, msgs/s, bytes/s, RTT. TA connects/closes a phone and sends a burst → numbers move live. |
| 7 | Closed socket | Close a phone's tab or airplane mode while others chat → server keeps running, others keep chatting, count −1 within ~7 s. |
| 8 | Two protocols | Phone ⋮ → Settings → "Protocol B" (instant switch; the line under "Chats" shows HTTP + SSE). Send/receive + short airplane test. Explain the difference (PDF §3). |
| 9 | Distinct chat logs | Open chat with B, then with C; send/receive in each; each log separate. |
| F1 | Registration + storage | Register new user, log in, wrong password rejected; log in on a 2nd device → history; `Ctrl+C` + `npm start` → nothing lost. |
| F2 | E2E encryption | Point at the dashboard's server log: `CIPHERTEXT "…"` (and the lock notice at the top of each chat). Explain X25519 → HKDF → AES-256-GCM; libraries = noble. |

## If something goes wrong
- The page shows plain text with no colours → it was opened as a file (address starts with `file://`). Open `http://localhost:3000` (laptop) or the address Terminal prints (phones).
- Phone shows "connecting…" forever → it is on a different network, or the hotspot isolates clients.
- Page will not load at all → wrong IP (use the one the terminal prints for Wi-Fi), or macOS firewall blocked node.
- A message shows "cannot be decrypted on this device" → the phone did not have the sender's public key yet. Go back to the chat list and open the chat again (the key list refreshes automatically).
- Start fresh → `Ctrl+C`, `npm run reset-db`, `npm start`, and on phones ⋮ → Settings → Log out.
