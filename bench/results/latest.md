# Benchmark results

2026-12-07T14:37:40.491Z · Intel(R) Xeon(R) Processor @ 2.30GHz · linux 6.18.44-fc-v1300 · Node v22.23.5 · server 127.0.0.1

## 1. Protocol comparison (one-way latency in ms, 200 sequential 100-byte messages; burst = 200 back-to-back)

| protocol | n | min | avg | p50 | p95 | max | lost | bytesPerMsg | burstMsgsPerSec | burstDelivered |
|---|---|---|---|---|---|---|---|---|---|---|
| A · WebSocket | 200 | 0.27 | 0.5 | 0.45 | 0.68 | 7.57 | 0 | 504 | 8109 | 200/200 |
| B · HTTP+SSE | 200 | 0.81 | 1.34 | 1.03 | 2.15 | 17.07 | 0 | 1108 | 672 | 200/200 |
| raw TCP | 200 | 0.22 | 0.46 | 0.4 | 0.63 | 7.42 | 0 | 519 | 6379 | 200/200 |
| raw UDP (ARQ) | 200 | 0.22 | 0.42 | 0.31 | 0.53 | 6.9 | 0 | 715 | 3968 | 200/200 |

## 2. Scalability (group message fan-out over WebSocket, 40 messages per size)

| receivers | avgMs | p95Ms | lastReceiverAvgMs | lastReceiverP95Ms |
|---|---|---|---|---|
| 1 | 0.59 | 0.8 | 0.59 | 0.8 |
| 5 | 0.81 | 1.19 | 0.85 | 1.3 |
| 10 | 0.87 | 1.38 | 0.95 | 2.46 |
| 25 | 1.01 | 2.25 | 1.29 | 5.82 |
| 50 | 1.01 | 2.04 | 1.29 | 2.44 |
| 100 | 1.78 | 2.71 | 2.4 | 4.13 |

## 3. End-to-end encryption (WebSocket, 200 messages per row)

| size | plainAvgMs | plainP95Ms | e2eAvgMs | e2eP95Ms | plainBytes | e2eBytes | encryptMicros |
|---|---|---|---|---|---|---|---|
| 100 | 0.43 | 0.57 | 0.9 | 1.74 | 111 | 251 | 60 |
| 1000 | 0.58 | 0.77 | 0.89 | 1.13 | 1011 | 1451 | 66 |

Group encryption for 10 members: 375 µs per message.

## 4. UDP vs TCP under simulated loss

| variant | loss | n | min | avg | p50 | p95 | max | lost | retransmits | duplicatesDropped |
|---|---|---|---|---|---|---|---|---|---|---|
| TCP | 0% | 150 | 0.17 | 0.45 | 0.33 | 0.58 | 9.14 | 0 | kernel | kernel |
| UDP | 0% | 150 | 0.21 | 0.56 | 0.5 | 0.74 | 9.07 | 0 | 0 | 0 |
| UDP | 10% | 150 | 0.27 | 29.39 | 0.59 | 179.61 | 481.96 | 0 | 23 | 44 |
| UDP | 25% | 150 | 0.23 | 71.98 | 0.52 | 473.92 | 1103.81 | 0 | 53 | 161 |
