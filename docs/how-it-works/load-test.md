# Load test: how much Snap can take

The question: how many chat messages a second can Snap deliver live, and how fast, with one
API copy and with three? "Delivered" means the friend's socket received the push, not only that
`POST /messages` answered 201.

## How it runs

```text
laptop: load-test.ts                                  server (2 vCPUs)
 100 test users, one socket each ──WSS──► Traefik ─► API copies ◄── RabbitMQ: every copy
 a sender: POST /messages/<friend> ─HTTPS─►                │          gets every message
 the friend's socket receives "message_received" ◄─────────┘
 delivery time = received − just before the send, both on the laptop's clock
```

- [`backend/scripts/load-users.ts`](../../backend/scripts/load-users.ts) makes the test users
  straight in the database, in mutual-friend pairs, and removes them afterwards with their
  messages. It needs neither the registration code nor `/register`'s rate limit. The run's
  throwaway password only goes in, on stdin, and is never printed.
- [`backend/scripts/load-test.ts`](../../backend/scripts/load-test.ts) logs every user in and
  opens one socket per user, like an open app. Then it sends messages at a fixed rate in steps
  (50, 100, 200 … a second), whether or not the server keeps up. Waiting for each answer would
  hide an overloaded server by slowing the sender down. Each message's text carries a number,
  so a push can be matched even when it arrives before the HTTP answer.
- Per step it reports the delivery time (p50, p95, p99: half, 95 % and 99 % of messages were
  faster), HTTP errors, sockets connected, and its own lag and CPU, so a slow generator isn't
  blamed on Snap. A step stops the run when p95 goes over 2 s or more than 5 % fail.
- During the runs the server's containers were sampled every few seconds, and Traefik's access
  log gave the server's own answer time for every request.

## Setup

| | |
|---|---|
| Server | Azure `Standard_B2pls_v2`: 2 Arm vCPUs, 4 GB, burstable (918 CPU credits banked; the tests used about 15) |
| Stack | Snap `9fe9bce`, Traefik v3.8.0, Postgres, RabbitMQ, 1 worker |
| Load | 100 test users in 50 pairs, from a laptop in Sweden, about 10 ms round trip to `/health` |
| Steps | 60 s each, the laptop's HTTPS connections capped and opened before each step: 32 for the 3-copy rows up to 400 a second (nothing waited for a connection at those rates), 64 for the rest |

One run each, on 2 December 2026.

## Results

End-to-end delivery time, from the laptop through the server to the friend's socket:

| Messages a second | 3 copies: p50 / p95 / p99 | 1 copy: p50 / p95 / p99 |
|---|---|---|
| 50 | 15 / 79 / 110 ms | 13 / 68 / 103 ms |
| 100 | 16 / 93 / 120 ms | 13 / 71 / 104 ms |
| 200 | 22 / 108 / 147 ms | 15 / 83 / 114 ms |
| 400 | 30 / 116 / 144 ms | 19 / 114 / 257 ms |
| 600 | 157 / 543 / 625 ms | 26 / 116 / 156 ms |
| 800 | stopped: the queue grew to 3 s | 438 / 734 / 816 ms ¹ |

¹ The laptop was the limit by then: requests waited for one of its 64 connections 91 % of the
step. The server itself still answered in about 53 ms.

What the server did, from Traefik's log and the container samples:

| Offered | 3 copies: handled / server answer p50 / CPU | 1 copy: handled / server answer p50 / CPU |
|---|---|---|
| 400 a second | 400 / 8–9 ms / ~142 % | 400 / 6–7 ms / ~105 % |
| 600 a second | 600 / 52–67 ms / ~170 % | 600 / 9–12 ms / ~143 % |
| 800 a second | **~615** / 59–64 ms / ~170 % (flat) | **~790** / 50–55 ms / ~160 % |

CPU is of 200 % (2 cores). About 170 % is full in practice: the rest goes to the system,
Docker and the sampling.

**With 3 copies Snap tops out at about 615 messages a second on this server.** Offered 800,
it still handled about 615, and its CPU stayed flat: more input, no more output. **One copy
handled about 790.**

## Why one copy beats three here

- **Every message goes to every copy.** A push has to reach the copy that holds the friend's
  socket, so every copy's relay receives every message, unpacks it and checks for sockets. With
  three copies that's three times the work per message.
- **The copies share the same 2 cores.** Three Bun processes, each with its own memory and
  garbage collection, compete for them.
- **One Bun process already uses both cores.** JavaScript runs on one, but Bun does network,
  database and garbage-collection work on other threads; one copy reached 171 % CPU.

Where the CPU went at 600 a second with 3 copies: API copies ~62 %, Postgres ~40 %, RabbitMQ
~33 %, Traefik ~33 % (HTTPS for every request and push). The whole server is the limit, not one
part.

So on one small server, the three copies are for staying up, not for speed: a crashed copy is
replaced without users noticing (see below), and deploys switch versions without downtime. Here
that safety costs about a quarter of the capacity. More capacity needs more cores or more
machines, or pushes routed only to the copy that holds the friend's socket instead of every copy.

## A crash under load

3 copies, 300 messages a second for 90 s, `kill -9` on one copy after 30 s:

| Seconds into the step | Sent / answered 201 / failed / delivered / sockets connected |
|---|---|
| 27–29 | 300 / 300 / 0 / 300 / 100 |
| 30, the crash | 300 / 287 / 13 / 230 / 66 |
| 31 | 300 / 300 / 0 / 285 / 69 |
| 32 | 300 / 300 / 0 / 297 / 96 |
| 34 onwards | 300 / 300 / 0 / 300 / 100 |

- **13 of 27,000 sends failed**, all in the crash second. They were already inside the copy
  that died, and Traefik never resends a request that reached a copy, because a message must
  not be sent twice. The sender's app shows the error.
- **76 pushes missed recipients who were reconnecting.** Those messages were saved; the app
  fetches them when its socket is back.
- **34 sockets dropped, all back within 4.2 s.** Docker restarted the copy, and it took traffic
  again once Postgres, RabbitMQ and its relay were up.

## The test's own pitfalls

The first runs measured the test, not Snap.

- **A TLS handshake storm.** By default Bun's `fetch` opens a new HTTPS connection for every
  request that has to wait, up to 256, and closes them when idle. Every new connection is a TLS
  handshake at Traefik. At 400 a second the laptop's connections jumped from 133 to 356 in 5 s,
  Traefik used 118 % CPU and p95 reached about a second; once the pool stopped changing, the same
  rate ran at about a 10 ms server answer time. The fix is Bun's own cap,
  `BUN_CONFIG_MAX_HTTP_REQUESTS`, with the pool opened before each step. Real phones keep one
  long-lived connection each.
- **Too few connections.** With the cap at 32, a step at 600 a second showed 2–3 s delays, but
  Traefik's log showed the server answering in 27 ms: only about 585 requests a second could
  get through 32 connections. With 64, the server's real limit showed. The report now flags a
  step as generator-limited when requests waited for a connection more than 5 % of the time.
- **Compare both sides.** The client's timing alone can't tell a slow server from a slow
  generator. Traefik's timing for the same requests can.

## Run it

On the server, in the tools image (the password file is made on the laptop and piped in):

```sh
bun scripts/load-users.ts create 100 < password-file > users.json
bun scripts/load-users.ts remove
```

On the laptop, from `backend/`:

```sh
BUN_CONFIG_MAX_HTTP_REQUESTS=64 LOAD_BASE_URL=https://<host> \
  LOAD_USERS_FILE=users.json LOAD_PASSWORD_FILE=password-file \
  LOAD_STEPS=50,100,200,400,600,800 LOAD_STEP_SECONDS=60 LOAD_REPORT=report.json \
  bun scripts/load-test.ts
```

Ctrl-C stops at once and still writes the report.

## Limits of this test

- One run per setup. The pattern holds across every step, but the exact numbers would move a
  little between runs.
- One generator on one laptop, 100 users. It measures sending and live delivery of chat
  messages, not photo uploads or many thousands of idle sockets.
- A burstable VM: with its CPU credits used up, it would be much slower.
