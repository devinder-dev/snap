# Snap's production stack

The shared VM can publish ports 80 and 443 once. The shared Traefik edge receives HTTPS and sends requests for Snap's hostname to three API copies. Each copy can use the same Postgres database and RabbitMQ broker. The worker removes expired photos.

```text
Internet -> shared Traefik :443 -> edge -> API x3 -> private -> Postgres
                                           |          |
                                           |          +-----> RabbitMQ
                                           |          |
                                           |        worker -> outbound
                                           |                      |
                                           +-----> Oracle Object Storage
```

- **External network.** `edge` is a shared Docker bridge created outside Snap. Traefik finds the `snap-api-v3` router by its Docker labels and forwards to port 3000 on that bridge. For example, `SNAP_HOST=snap.example.test` only matches requests for that host. Only trusted projects should join the bridge. Snap trusts one forwarded-IP hop because the edge proxy is its public entry point.
- **Private network.** Snap creates an internal bridge for services such as Postgres. The database and broker attach only to it. Snap publishes no host ports. The API reaches Oracle through `edge` and the worker, sweep and e2e use `outbound`, a regular bridge with an internet route. No other project needs access to the private bridge.
- **Image by SHA.** The full Git commit hash in `SNAP_SHA` selects a specific release, such as the image tagged with the checkout's 40-character commit. The app tag runs API, worker and sweep. The tools tag runs migrations, e2e and demo seeding. Both are multi-platform releases.
- **Memory limit.** Docker applies a ceiling to each container. For example, each API copy can use up to 256 MiB. The six long-running containers total 2,432 MiB of limits. With the host and edge measured at about 460 MiB, that leaves roughly 1.2 GiB on the 4 GiB VM before on-demand tools. RabbitMQ alarms at 512 MiB, below its 768 MiB limit. Measure baseline use and headroom before the proof. An alarm causes the API to drop live pushes without losing the HTTP write.
- **Demo mode.** Public registration returns HTTP 403 unless a request includes the server's code in the `x-snap-registration-code` header. The app leaves public visitors on seeded accounts and explains the 403 in Swedish. The code stays on the server and in the operator's test environment. When the code is unset, the laptop and CI keep open registration.
- **S3-compatible endpoint.** Oracle implements S3 requests for objects in a bucket. An endpoint such as the namespace host from Terraform's `s3_endpoint` output lets Bun call Oracle using the same upload, presign, and delete functions.

## Try it yourself

Use the [rolling deploy](deploy.md) to install and update the server. For a
standalone rehearsal, start the shared edge first and use the production file.
Keep the server's `.env` private.

```sh
cp -n .env.prod.example .env
chmod 600 .env
# Fill in .env in an editor. Use independent hex values for DB and broker passwords.
docker compose --env-file .env -f compose.prod.yml config --quiet
docker compose --env-file .env -f compose.prod.yml pull
docker compose --env-file .env -f compose.prod.yml up -d
docker compose --env-file .env -f compose.prod.yml ps
docker compose --env-file .env -f compose.prod.yml run --rm seed-demo
```

Generate the database and broker passwords with separate `openssl rand -hex 32` calls. Hex characters work both as passwords and inside the connection URLs. Use a separate random registration code and JWT secret. Set `SNAP_DEMO_PASSWORD` to seed the three demo accounts. Anna and Ben start as mutual friends. Cara starts with nobody. Rerunning seeds the Anna–Ben friendship without removing relationships made during a demo.

On the public host, `curl -fsS https://<host>/health` checks liveness, and `/health/ready` checks Postgres, RabbitMQ, and the relay on the responding copy. Docker and Traefik both probe `/health/traffic`. It answers 503 while a copy drains, and after a (re)start until the copy has once been fully ready (at most 10 seconds). After that it only reads local drain state. Migrations run as a one-shot service. The Postgres and RabbitMQ named volumes survive a normal Compose stop or down. Reuse the same project name and the same volume credentials when starting again.

### Rehearsal measurements

On the 3,901 MiB test VM, the stack used 1,120 MiB including the 188 MiB
S3 stand-in. Without it, the estimate is about 930 MiB (24%), above Oracle's
20% idle memory threshold. RabbitMQ used 132 MiB and did not raise an alarm.
This was a snapshot after e2e. Oracle's idle assessment runs over several days.

In the live chat rehearsal, clients reconnected in about one second after two
API processes crashed. Docker restarted both. To rehearse a crash on a disposable
VM, use `sudo kill -9 "$(docker inspect -f '{{.State.Pid}}' snap-prod-api-1)"`.
A deliberate `docker kill` can leave the container stopped under
`unless-stopped`. Start it again with Compose if you intentionally stop it.

On the live server, the same crash of the two copies that held both phones'
sockets gave 13 HTTP 502 responses in about 1.5 seconds. Traefik learns that a
copy died only from Docker's events, and until then it still sends requests to
it. The phones reconnected within that gap, their catch-up reads failed, and
the chat showed an error banner that stayed. Two fixes close the gap:

- **Edge.** The retry middleware resends a request to another copy, but
  only when not one byte of it reached the dead one. A message can't be sent
  twice and a snap can't be marked viewed twice. A 500 from Snap is not retried.
- **App.** The five catch-up reads retry quietly at 200, 400 and 600 ms, each
  plus up to 100 ms of random delay so that many phones don't retry at the same
  moment (`snap/lib/api.real.ts`, tested in `snap/lib/api.real.test.ts`). The
  chat also reloads when a push arrives while its error banner shows.

The next crash test found two more gaps. A restarted copy can come back on a new
IP, and requests to the old one waited for Traefik's 30-second connect timeout:
one signup took 33.5 seconds. The shared edge now gives up a connection after
2 seconds. In the crash after that, the slowest request took 2.1 seconds, but 3 of
565 requests still failed in the first 3 seconds:

- **Retries kept the old list.** A request keeps the server list it started with,
  even while it is retried. In a local rehearsal on Traefik v3.7.19, the list
  changed to "live copy only" at 2.2 seconds, and a request that was still
  retrying kept trying the dead copies until it failed at 3.1 seconds. So Traefik
  now also asks each copy itself, every second, on `/health/traffic`. A copy that
  fails is marked down inside that same list, so a request being retried skips
  it. The retry tries up to 6 times, starting 500 ms apart, and starts no new try
  more than 5 seconds after the request. When 2 of 3 copies crashed under steady
  traffic, the errors went from 93 of 348 requests (old retry), to 8 (health check
  only), to 4 (both). The last 4 were sent at the moment of the crash, to a copy
  that already had them, and no proxy may safely resend those.
- **A copy took traffic too early.** Docker called a restarted copy healthy
  0.15 seconds before it had connected to RabbitMQ, and a live push sent through
  it then would have been lost. Now `/health/traffic` answers 503 until the copy
  has once been fully ready, or for at most 10 seconds
  (`backend/src/http/health.ts`, tested in `health.test.ts`).

Traefik's passive health check was not used. It counts every 5xx answer as a
failure, so one endpoint with a bug, or `/health/ready` during a RabbitMQ
outage, could take healthy copies out of rotation.

## Oracle photo storage

Use Oracle's **Customer Secret Key** for the photo-storage identity. Its access-key ID goes in `S3_ACCESS_KEY_ID`. Its secret half goes in `S3_SECRET_ACCESS_KEY`. The key for signing Terraform API requests is separate. Create both by hand and keep their secrets out of Git and Terraform state. Give the storage identity access to the private photos bucket and stay within the tenancy's shared Always Free storage and request limits.

- `S3_REGION` is the OCI region identifier, such as `eu-stockholm-1`.
- `S3_BUCKET` is the photos bucket name from Terraform's `bucket_names` output.
- `S3_ENDPOINT` is the namespace host, without a bucket or object suffix. Copy `terraform -chdir=terraform output -raw s3_endpoint` from the server repo. Oracle's current commercial path-style form is `https://<namespace>.compat.objectstorage.<region>.oci.customer-oci.com`. If OCI supplies `https://<namespace>.compat.objectstorage.<region>.oraclecloud.com` for your tenancy, use the supplied namespace endpoint. Keep the region and hostname consistent when signing.
- With the custom endpoint, Snap uses Bun's path-style addressing. The bucket goes in the path, as in `/photos/object-id`. Virtual-hosted addressing puts the bucket in the hostname and uses OCI's different `vhcompat` endpoint. A phone fetches the presigned URL straight from Oracle, so the host must be reachable outside Docker.

[Oracle S3 compatibility and Customer Secret Keys](https://docs.oracle.com/en-us/iaas/Content/Object/Tasks/s3compatibleapi.htm) · [Oracle path-style and virtual-hosted endpoints](https://docs.oracle.com/en-us/iaas/Content/Object/s3-virtual-style.htm)

## What can go wrong

- **Traefik 404.** Check the requested hostname, `SNAP_HOST`, and the `traefik.enable` label.
- **502 or 504.** Check that the copies joined `edge` and listen on port 3000. Inspect `docker network inspect edge`.
- **`SignatureDoesNotMatch`.** Compare the endpoint, region, addressing style, and Customer Secret Key with the photos bucket.
- **403 on registration.** Check the operator code and the request's registration header. Public app users can log in with an existing demo account.
- **Compose refuses to start.** The error names the missing `.env` setting. Use `config --quiet` to check without printing resolved secrets.
- **RabbitMQ alarm or out-of-memory restart.** Check `docker stats --no-stream` and the broker logs. Confirm whether normal memory use is below the alarm before running the proof.

## Runtime and debugging

The `app` target uses Bun's distroless image. **Distroless** means the runtime
ships with enough OS files to run Bun and the app, without a shell or package
manager. In the rehearsal, it was 257 MB versus 379 MB for the old Debian slim
runtime. Trivy reported 39 findings (0 HIGH/CRITICAL) versus 241 (46
HIGH/CRITICAL). Debian remains in the tools image and dependency build stages.

Read normal logs with `docker compose -f compose.prod.yml logs api worker`.
For a disposable debugging shell, join one copy's process and network namespaces:

```sh
id=$(docker compose -f compose.prod.yml ps -q api | head -n 1)
test -n "$id" && docker run --rm -it --pid="container:$id" \
  --network="container:$id" busybox:1.37.0 sh
```

Inside, `ps` shows the shared process list and `wget -qO- http://127.0.0.1:3000/health`
checks that copy directly. The helper does not need the Docker socket or
privileged mode. Exit the shell and Docker removes it.

New registrations use letters A–Z, digits, underscores, dots and hyphens
in names of 1–32 characters. The names `.` and `..` are reserved as path
segments. This keeps new usernames usable in routes such as
`/messages/alex-2`, even though the edge blocks ambiguous path escapes.
Existing accounts are unchanged.

Postgres and RabbitMQ use matching patch tags in production, laptop and CI.
The root Dependabot Docker Compose job includes `compose.prod.yml`. Review
updates to both pins together.

[Dependabot Compose filename matching](https://github.com/dependabot/dependabot-core/blob/main/docker/lib/dependabot/docker_compose/file_fetcher.rb)
