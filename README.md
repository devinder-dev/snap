# Snap

[![CI](https://github.com/devinder-dev/snap/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/devinder-dev/snap/actions/workflows/ci.yml)
[![CodeQL](https://github.com/devinder-dev/snap/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/devinder-dev/snap/actions/workflows/codeql.yml)

A Snapchat-style app: send photo and text snaps that can be viewed once and disappear after
24 hours, chat with friends, and get every update live.

**Expo (React Native) · Bun · Fastify · PostgreSQL · S3-compatible storage · socket.io · RabbitMQ · Docker ·
Traefik** — the backend runs as three copies behind one address.

> **Status:** the backend runs as three copies behind Traefik. Live pushes cross between them
> through RabbitMQ, and a worker deletes each snap when its 24-hour timer runs out, with retries,
> a dead-letter queue and an hourly safety-net sweep. GitHub Actions starts that whole stack and
> runs the end-to-end test on every push, then publishes the images to ghcr.io and, while the
> server is live, deploys them without downtime. On a live cloud server, a load test, crash tests
> and a restore drill measured it (see [How much it can take](#how-much-it-can-take)).
> **Right now the server is parked** (since 3 December 2026): the demo is offline, CI still tests
> and publishes every push, and the last database backup waits in the bucket (see
> [Running for real](#running-for-real)). The app works end to end; its look gets more work later.

## How it works

- [Why it's built this way: the architecture decisions](docs/architecture-decisions.md)
- [Production stack and the shared edge](docs/how-it-works/production-stack.md)
- [Deploy and roll back while Snap is serving](docs/how-it-works/deploy.md)
- [Backups and restore](docs/how-it-works/backups.md)
- [Load test: how much Snap can take](docs/how-it-works/load-test.md)
- [Deployment and parking runbook](docs/deployment.md)

## What it does

- **Accounts** — register, log in; 15-minute JWT access tokens refreshed automatically with a
  30-day refresh token. Login and registration are rate-limited.
- **Friends** — add someone, they add you back, you're friends. Snaps only go to friends.
- **Snaps** — a photo, with an optional caption, to one or many friends. It is opened through
  a presigned S3 link that lasts 5 minutes at most — never past the snap's expiry — and **only once**: the read that authorizes it also marks it viewed.
  The sender is told if you screenshot it. After 24 hours the photo and the row are deleted.
- **Chat** — one-to-one messages with paged history and a conversation list.
- **Live pushes** — new snaps, messages, friend requests and screenshots arrive over a
  WebSocket. Every write goes over HTTP and is saved in PostgreSQL first; a push only tells the
  phone about it (a chat message carries its text, a snap only its id). So a missed push is
  never lost data — the app refetches whenever it reconnects.

## Where it started — one server

```mermaid
flowchart LR
    app["Expo app"] -->|"HTTP: auth, friends, snaps, chat"| api["Fastify API on Bun"]
    api -->|"socket.io: live pushes"| app
    api --> pg[("PostgreSQL")]
    api -->|"upload / delete photos"| s3[("AWS S3")]
    app -.->|"5-minute presigned link"| s3
```

This can't simply be copied onto more servers: each user's socket lives in **one** server's
memory, so a message saved by server 1 can't be pushed to someone connected to server 2.

## Where it is now — three copies behind Traefik

```mermaid
flowchart TB
    app["Expo app"] -->|"HTTPS + WebSocket"| lb["Traefik"]
    lb --> api1["api copy 1"]
    lb --> api2["api copy 2"]
    lb --> api3["api copy 3"]
    api1 <--> mq["RabbitMQ"]
    api2 <--> mq
    api3 <--> mq
    mq <-->|"expiry jobs, retries"| worker["Worker"]
    worker --> data[("PostgreSQL + S3")]
    api1 --> data
    api2 --> data
    api3 --> data
```

Every api copy is identical and keeps no state of its own. After each write it publishes an
event; RabbitMQ hands a copy to every api copy, and whichever one holds the recipient's socket
pushes it. No sticky sessions needed — the app connects over WebSocket only.

docker compose runs everything on one server: it restarts a copy that crashes, and Traefik only
sends traffic to the copies that are healthy. Neither knows which copy holds whose socket —
that's RabbitMQ's job. Docker compose rather than Kubernetes on purpose: three copies on one
server are enough to prove that every push reaches its phone, with far less to run. This and
the other choices, with what each one costs: [architecture decisions](docs/architecture-decisions.md).

### Following one message across copies

```mermaid
sequenceDiagram
    participant Anna as Anna's phone
    participant A1 as API copy 1
    participant PG as PostgreSQL
    participant MQ as RabbitMQ
    participant A2 as API copy 2
    participant Ben as Ben's phone
    Anna->>A1: POST /messages/ben
    A1->>PG: INSERT the message (the source of truth)
    A1-->>Anna: 201 Created
    A1->>MQ: publish message.created
    MQ->>A1: copy for server 1
    MQ->>A2: copy for server 2
    A2->>Ben: message_received
    Note over A1: Server 1 pushes to Anna's other devices
```

### A snap's 24-hour timer

```mermaid
sequenceDiagram
    participant API as API copy
    participant Wait as snap.expiry.wait
    participant Q as snap.expire.queue
    participant W as Worker
    participant Retry as snap.retry.wait
    participant Dead as snap.dead.queue
    API->>Wait: snap.created - waits 24 h, nobody reads this queue
    Wait->>Q: time is up - RabbitMQ dead-letters it
    Q->>W: delete snap 42
    alt S3 and Postgres answer
        W->>W: delete the photo, then the row, ack
    else it failed, attempts left
        W->>Retry: same job, attempt + 1
        Retry->>Q: back in line after 30 s
    else it failed 3 times
        W->>Dead: kept 7 days for a human to inspect
    end
```

An hourly sweep (`bun run sweep`, run by a systemd timer on the server) deletes anything the timer missed,
so a lost or dead-lettered job never leaves a photo behind.

## Running for real

```mermaid
flowchart LR
    subgraph vm["One cloud VM: 2 Arm vCPUs, 4 GB"]
        traefik["Traefik: HTTPS, health checks"] --> api["3 api copies"]
        deploy["deploy.sh"] -->|"pull by commit SHA, start new, drain old"| api
        api <--> mq["RabbitMQ"]
        mq <--> worker["Worker"]
        api --> pg[("PostgreSQL")]
        timers["Timers: nightly backup, hourly sweep"]
    end
    phone["Expo app"] -->|"HTTPS + WebSocket"| traefik
    ci["GitHub Actions"] -->|"SSH: deploy one commit"| deploy
    ci -->|"images"| ghcr[("ghcr.io")]
    api -->|"S3 API"| photos[("Oracle photos bucket")]
    timers -->|"Postgres dump"| backups[("Oracle backups bucket")]
```

- **Where.** One VM with 2 Arm vCPUs and 4 GB on Azure for Students credit, because Oracle's
  free Arm VMs had no capacity. Photos and backups live in Oracle Object Storage, reached
  through its S3 API. Both clouds are Terraform in the shared
  [`server`](https://github.com/devinder-dev/server) repository, which also runs the Traefik
  edge with Let's Encrypt certificates.
- **Deploys.** While the server is live, every push to `main` that passes CI is deployed: the
  new copies start, turn healthy, and the old ones drain. A probe sending requests through two
  live deploys got HTTP 200 for 1,727 of 1,727 and 1,631 of 1,631. While it is parked, CI tests
  and publishes each push and skips the deploy. [Deploy](docs/how-it-works/deploy.md)
- **Backups.** A nightly dump goes to a versioned bucket. The restore drill loaded a backup
  into a throwaway database and fetched its photo: 1/1 HTTP 200.
  [Backups](docs/how-it-works/backups.md)
- **Cost.** About $1 a day while it runs. Between showings it is parked: writes stop, a final
  backup passes a restore test, then `terraform destroy`, and nothing is billed. Bringing it
  back is `terraform apply`, the setup steps and a restore. [Runbook](docs/deployment.md)

## How much it can take

Measured on the live server (2 vCPUs, 4 GB), with 100 test users sending chat messages from a
laptop at a fixed rate. Delivery time runs from the send until the friend's socket receives
the push.

| | 3 copies | 1 copy |
|---|---|---|
| Delivery at 400 messages a second, p50 / p95 | 30 / 116 ms | 19 / 114 ms |
| Most messages a second the server handled | about 615 | about 790 |
| One copy killed at 300 messages a second | 13 of 27,000 sends failed; every socket back within 4.2 s | (no other copy to take over) |

On two cores, one copy is faster than three: every copy receives every message, so the work per
message grows with the number of copies, while the cores stay the same. The three copies are
there so a crash or a deploy doesn't take Snap down. Method, all the numbers, and the mistakes
the first runs made: [load test](docs/how-it-works/load-test.md).

## Repository

```
backend/          Fastify API on Bun — routes, services, Postgres repository, S3, socket.io, RabbitMQ
  db/migrations/  SQL migrations (dbmate)
  scripts/        the e2e and load tests, the sweep, migrations, the restore photo check
snap/             Expo app (SDK 54, expo-router) — runs in Expo Go
infra/            Traefik and RabbitMQ settings; the server's deploy, backup, restore and sweep
                  scripts and their timers
docs/             how each part works, and why it's built this way
compose.*.yml     the stack in containers: laptop (stack), GitHub Actions (ci), the server (prod)
```

## Run it locally

You need Bun, Docker, and an S3 bucket with an IAM user that can put, get and delete objects
in it (policy in [`backend/infra/s3-policy.json`](backend/infra/s3-policy.json)).

```bash
docker compose up -d                  # PostgreSQL :5432, RabbitMQ :5672 (web UI :15672)
cd backend
cp .env.example .env                  # DATABASE_URL, RABBITMQ_URL, JWT_SECRET_KEY, S3_*
bun install && bun run migrate
bun run dev                           # http://localhost:3000
bun run worker                        # in a second terminal: deletes snaps when their 24 h are up
bun run e2e                           # in a third terminal: 69 end-to-end checks

cd ../snap
cp .env.example .env                  # EXPO_PUBLIC_API_URL = your computer's LAN address
bun install && bunx expo start        # scan the QR code with Expo Go
```

### The whole stack in containers — three copies behind Traefik

The same `backend/.env`, but everything runs in Docker: Traefik in front, three api copies,
the worker, and the migrations before them.

```bash
export COMPOSE_FILE=docker-compose.yml:compose.stack.yml
docker compose up -d --build          # API through Traefik: http://localhost:8080
docker compose ps                     # 3 api copies, healthy; the worker; migrate exited 0
docker compose run --rm e2e           # the e2e, Anna on copy 1 and Ben on copy 2
docker kill snap-api-2                # fail a copy: its phones reconnect to another one
docker compose up -d                  # bring it back
```

Point the app at it with `EXPO_PUBLIC_API_URL=http://<your LAN address>:8080`. Traefik's
dashboard, showing which copies are live, is at http://localhost:8081.

More detail: [backend/README.md](backend/README.md) (HTTP API, realtime events, snap expiry) and
[snap/README.md](snap/README.md) (app architecture).
