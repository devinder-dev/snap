# Architecture decisions

Why Snap is built the way it is. Each section names the choice, the main alternative, and
what the choice costs. The numbers come from tests on the live server. The pages under
[How it works](how-it-works/) have the details.

| Question | Chosen | Main alternative |
| --- | --- | --- |
| [How a push reaches a phone on another copy](#1-pushes-across-copies-our-own-relay-over-rabbitmq) | Our own relay over RabbitMQ | The socket.io Redis adapter |
| [What a push carries](#2-a-push-is-a-notice-the-data-is-in-postgres) | A notice; the data is already in Postgres | The socket as the only way data arrives |
| [Keeping a phone on one copy](#3-no-sticky-sessions-websocket-only) | WebSocket only, no sticky sessions | Sticky sessions |
| [Which copies get each event](#4-every-copy-receives-every-event) | Every copy | Only the copy that holds the socket |
| [How many copies](#5-three-copies-on-one-server) | Three, on one server | One |
| [Deleting a snap after 24 hours](#6-snap-expiry-a-timer-and-a-sweep) | A RabbitMQ timer and an hourly sweep | The sweep alone |
| [Where the deleting runs](#7-a-separate-worker) | A separate worker | Inside the API |
| [Running the containers](#8-docker-compose-not-kubernetes) | docker compose | Kubernetes |
| [Load balancer](#9-traefik) | Traefik | nginx or Caddy |
| [Where it runs](#10-one-small-vm-parked-when-not-shown) | One small VM, parked when not shown | A paid host or platform |
| [The database](#11-postgres-in-a-container-with-nightly-backups) | Postgres in a container, backed up nightly | A managed database |
| [Deploying](#12-deploys-from-github-actions-over-ssh) | GitHub Actions over SSH | The server pulls releases itself |
| [Testing](#13-ci-runs-the-whole-stack) | The whole stack in CI on every push | Unit tests with mocks |

## 1. Pushes across copies: our own relay over RabbitMQ

**The problem.** A socket lives in one copy's memory. Anna is connected to copy 1 and sends
Ben a message, but Ben's socket is on copy 2. Copy 1 can save the message, but it can't push
it to Ben.

**Chosen.** After each write, the API publishes an event such as `message.created` to the
`snap.events` exchange. Every API copy has its own queue, `realtime.<copy>`, bound to all
events. The copy that holds Ben's socket pushes the event to him. The queue is exclusive:
RabbitMQ deletes it when its copy disconnects, so a crashed copy leaves nothing behind.

**Alternative.** socket.io's Redis adapter does the same job with a few lines of setup.

**Why not the adapter.** Snap already needed a broker for its timer jobs, and only one
place in the code sends pushes, so the relay is one small file
([`relay.ts`](../backend/src/websocket/relay.ts)). The adapter would also add Redis as a
fourth service to run. And learning RabbitMQ was a goal of the project.

**Cost.** We maintain code that the adapter would have provided.

## 2. A push is a notice, the data is in Postgres

**Chosen.** Every write goes over HTTP and is saved in Postgres before anything is published.
The push only tells the phone that something changed: a chat message carries its text, a snap
only its id. The relay drops pushes that wait longer than 60 seconds.

**Why.** RabbitMQ, a copy or a phone can go away at any moment. When a push is lost, no data
is lost: the app fetches over HTTP again whenever its socket reconnects. With RabbitMQ
stopped, the API kept accepting writes.

**Cost.** A phone that missed a push shows the change only after it reconnects or refreshes.

## 3. No sticky sessions: WebSocket only

**Sticky sessions** make the load balancer send all of one user's requests to the same copy,
usually by setting a cookie. socket.io needs them when a connection starts with HTTP
long-polling, because every poll must reach the copy that holds the session.

**Chosen.** The app connects straight over WebSocket (`transports: ['websocket']` in
[`snap/lib/realtime.ts`](../snap/lib/realtime.ts)). A WebSocket is one long-lived
connection, so it stays on one copy anyway. HTTP requests can go to any copy, because no copy
keeps state of its own.

**Why.** Traefik can spread requests freely, and when a copy dies, its phones reconnect to
any other copy. In the crash test, all 34 dropped sockets were back within 4.2 seconds.

**Cost.** A network that blocks WebSockets gets no live pushes.

## 4. Every copy receives every event

**Chosen.** Each event goes to every copy's queue. The copy that holds the recipient's socket
pushes it, and the others drop it. No copy needs to know where anyone is connected.

**Alternative.** A presence registry, for example in Redis, records which copy holds each
user's socket, so every event goes to one copy only.

**Cost, measured.** The work per message grows with the number of copies. On the 2-vCPU
server, one copy handled about 790 messages a second and three copies about 615. At 400
messages a second, delivery times were the same (p95 114 ms with one copy, 116 ms with three).

**Why keep it.** Below a few hundred messages a second the cost doesn't show. A registry is
state of its own, and it goes stale exactly when a copy crashes. It earns its place when
copies run on several servers and the broadcast traffic becomes the bottleneck.

## 5. Three copies on one server

**Chosen.** Three API copies, even though the load test shows one copy is faster on two
cores.

**Why.** The copies are there to stay up, not for speed. When one copy crashes or a deploy
replaces it, the other two keep serving. One copy was killed at 300 messages a second:
13 of 27,000 sends failed, all in the crash second.

**Cost.** About three times the API's memory, plus the broadcast work from section 4. One
server is still a single point of failure: if the VM dies, Snap is down until it is rebuilt
and restored from a backup.

## 6. Snap expiry: a timer and a sweep

**Chosen.** When a snap is created, the API publishes `snap.created` to `snap.expiry.wait`, a
queue that nobody reads, with a 24-hour time to live. When the time is up, RabbitMQ moves the
message to `snap.expire.queue` (a dead letter), and the worker deletes the photo, then the
row. A failed job waits 30 seconds and runs again. After 3 attempts it goes to
`snap.dead.queue` for 7 days, for a person to look at. Every hour a sweep deletes any snap
past its expiry that the timer missed.

**The honest trade-off.** The sweep alone would do the job: it is one indexed query. The
timer is here to learn time-to-live and dead-lettering, and it deletes on time instead of up
to an hour late.

**What keeps the two safe together.** Both delete in the same order, photo first and row
second, so a photo is never left without the row that knows its key. Both can run twice: a
job for a snap that is already gone does nothing. As a last resort, the photos bucket deletes
anything older than two days.

**Cost.** Two paths to maintain. RabbitMQ refuses to change a queue's settings, so changing
the 24 hours means deleting the wait queue, and the timers waiting in it are lost. The sweep
deletes those snaps instead.

## 7. A separate worker

**Chosen.** Expired snaps are deleted by their own process, `bun run worker`, built from the
same image as the API.

**Why.** It restarts and scales on its own, and a slow storage call never holds up an HTTP
request.

**Cost.** One more container to run and watch.

## 8. docker compose, not Kubernetes

**Chosen.** docker compose runs everything on one server: Postgres, RabbitMQ, three API
copies and the worker, with the shared Traefik in front.

**Alternative.** An earlier plan ran the copies on Kubernetes.

**Why.** Three copies on one server are enough to prove that every push reaches its phone.
Compose is far less to run, and the point of this project is the realtime scaling, not the
cluster.

**Cost.** Compose doesn't move containers between servers or roll out a release by itself,
so the deploy script does the rollout: start the new copies, wait until they are healthy,
then take the old ones out.

## 9. Traefik

**Chosen.** Traefik, compared with nginx and Caddy.

**Why.** Traefik watches Docker and adds or removes copies as they start, stop or turn
unhealthy. It passes WebSockets through, gets its own Let's Encrypt certificates, and retries
a request that reaches a copy that just died. Open-source nginx needs a reload to learn about
new copies, and Caddy needs a plugin to read Docker.

**Cost.** Traefik needs Docker's API. On the server it reads it through a proxy that allows
reads only (HAProxy, in the shared [`server`](https://github.com/devinder-dev/server)
repository). Traefik also applies changes from Docker's events at most every two seconds, so
the deploy waits five seconds before it takes old copies out.

## 10. One small VM, parked when not shown

**Chosen.** Free only. The plan was Oracle's Always Free Arm VM. From 28 November 2026 Oracle
had no Arm capacity in Stockholm, so the VM runs on Azure for Students credit instead
(2 Arm vCPUs, 4 GB, about $1 a day, no card). The photo and backup buckets stay on Oracle.
Both clouds are written as Terraform in the `server` repository.

**Why.** It is a portfolio project. When nobody is looking at it, it is parked: a final
backup, then `terraform destroy`, which costs nothing. Bringing it back is `terraform apply`
and a restore ([runbook](deployment.md)).

**Cost.** A parked Snap is offline, and bringing it back takes a rebuild and a restore. The
Azure VM's CPU is burstable: it runs steadily at 30% and saves credits for bursts.

## 11. Postgres in a container, with nightly backups

**Chosen.** Postgres runs in a container with a volume on the VM. Every night a dump goes to a
versioned Oracle bucket, which keeps older versions for 14 days. The backup key can write and
read but not delete.

**Alternative.** A managed database, which costs money every month.

**Why.** Free only, and one container is enough for this load. The restore drill proved the
backups work, photo links included ([backups](how-it-works/backups.md)).

**Cost.** If the disk fails just before the nightly backup, up to 24 hours of writes are
lost. Restoring is a manual step.

## 12. Deploys from GitHub Actions over SSH

**Chosen.** CI builds the images, tags them with the commit SHA (never `latest`) and pushes
them to ghcr.io. It then connects to the VM over SSH with a key that can only run the deploy
script. The script starts the new copies, waits until they are healthy, waits five seconds
for Traefik, and drains the old ones ([deploy](how-it-works/deploy.md)).

**Why.** A deploy can't take Snap down. During two live deploys, a probe got HTTP 200 for
1,727 of 1,727 and 1,631 of 1,631 requests.

**Alternative.** The VM pulls new releases itself, so CI never connects to it.

**Cost.** Port 22 accepts any address, because GitHub's runners use many changing IP ranges.
SSH accepts keys only, and the deploy key runs nothing but the deploy script. A pull-based
deploy would let SSH accept only the operator's address.

## 13. CI runs the whole stack

**Chosen.** On every push, GitHub Actions starts Postgres, RabbitMQ, Traefik, three API copies,
the worker and an S3 stand-in, then runs the end-to-end test. The test users talk to
different copies, so every push has to cross RabbitMQ.

**Why.** It tests what actually breaks in a stack like this: the connections between the
parts. The stand-in means CI never holds real storage keys.

**Cost.** A few minutes per run. The stand-in differs from Oracle in small ways, such as the
format of its version list.

## At a bigger scale

These choices fit one server and a demo's traffic. With several servers, the first changes
would be presence routing instead of broadcast (section 4), a database with a replica or a
managed one (section 11), and a scheduler such as Kubernetes to place containers across
servers (section 8).
