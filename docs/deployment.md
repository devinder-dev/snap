# Snap deployment runbook

## Provision the shared VM

The VM runs on Azure for Students credit, because Oracle's free Arm VMs had no
capacity in the home region. Create it with the `azure/` module in the
[shared server repository](https://github.com/devinder-dev/server), as its
[Azure page](https://github.com/devinder-dev/server/blob/main/docs/how-it-works/azure.md)
describes. Oracle's `terraform/` module keeps the photos and backups buckets and
their app users. Keep credential material out of the variables files and
Terraform state.

Run this from the server checkout. Review each plan before applying.

```sh
terraform -chdir=azure plan                 # 8 to add
terraform -chdir=azure apply
terraform -chdir=azure output -json public_ips
terraform -chdir=terraform output -raw s3_endpoint
terraform -chdir=terraform output bucket_names
terraform -chdir=terraform output -raw photos_app_user
terraform -chdir=terraform output -raw backups_app_user
```

Create a DuckDNS name, and enter its name and token into the VM's root-only
`/etc/duckdns.env` following "The first boot" in the server repository's
[server page](https://github.com/devinder-dev/server/blob/main/docs/how-it-works/server.md). Start `duckdns.service`
and check that DNS resolves to the VM. Copy the server checkout's `edge/`
directory to the VM. Create the external Docker network and configure the
edge's private `.env` from its example. Test ACME staging first, then use
the production URL and a separate state filename.

```sh
sudo systemctl start duckdns.service
docker network inspect edge >/dev/null 2>&1 || docker network create edge
cd ~/edge
docker compose --env-file .env -f compose.yml -f compose.acme.yml up -d
```

## Install, deploy and enable jobs

Create one S3 customer secret key for each app identity in the OCI Console.
The photos key goes in `.env`. The backups key goes in `backup.env`.
Use the namespace endpoint from Terraform and the matching bucket and region
for each. Save the secrets directly into private files with mode 600.

Allow a new key to propagate. In the rehearsal, Oracle intermittently
returned `SignatureDoesNotMatch` with “The secret key required to complete
authentication could not be found” for about 10 minutes. After installing
the maintenance scripts, run `~/snap-deploy/bin/restore.sh versions` until
it succeeds five times in a row, including an empty version list for a
new key prefix. Verify that the photos key also succeeds repeatedly
before relying on either key or enabling the timers.

Put a trusted Snap checkout at `~/snap-bootstrap` on the VM. Install the
stable deploy scripts, clone the release source and configure the forced
command and pinned host key as described in [Deploying Snap](how-it-works/deploy.md).
Install the maintenance files from the same checkout:

```sh
cd ~/snap-bootstrap
install -m 700 infra/{backup,restore,restore-test,sweep,maintenance-common}.sh ~/snap-deploy/bin/
install -m 600 infra/backup-storage.py ~/snap-deploy/bin/
test -e ~/snap-deploy/backup.env || install -m 600 infra/backup.env.example ~/snap-deploy/backup.env
sudo install -m 644 infra/systemd/snap-{backup,sweep}.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
```

Fill in `~/snap-deploy/.env` from the [production example](../.env.prod.example),
including independent random hex values for the database and broker passwords.
Enter the actual HTTPS hostname and the demo password. Set `sha` to a
published main SHA that includes the backup tooling and deploy it:

```sh
~/snap-deploy/bin/deploy.sh "$sha"
cd ~/snap-deploy
read -r SNAP_SHA previous < deployed
export SNAP_SHA
compose=(docker compose -p snap-prod --env-file .env -f "releases/$SNAP_SHA/compose.prod.yml")
"${compose[@]}" run --rm --no-deps --pull never -T seed-demo
sudo systemctl enable --now snap-backup.timer snap-sweep.timer
systemctl list-timers snap-backup.timer snap-sweep.timer
curl -fsS "https://$snap_host/health/ready"
```

The sweep runs hourly and the backup starts at 02:15 UTC. System timers run
the jobs as `deploy`, so they work without an open login session.
`Persistent=true` lets systemd catch up after a missed start. Running a job
checks for live containers and shares the deployment lock. A parked stack
stays stopped.

Set GitHub's `DEPLOY_HOST` to the verified SSH endpoint and set
`SNAP_UPTIME_URL` to `https://<snap-host>/health/ready` while the app is live.
Enable **Email** and **Only notify for failed workflows** in the GitHub Actions
notification settings of the account responsible for the scheduled workflow.
GitHub sends scheduled-run notifications to the workflow's scheduling actor.
The check is scheduled twice an hour and requires HTTP 200. GitHub delays
scheduled runs and can drop them: from 30 November to 3 December 2026 it ran
only three times, so treat it as a rough signal rather than a monitor. It uses the public repo's
GitHub runner, so no external monitoring subscription is needed. Weekly CI
rebuilds and scans on Monday at 04:23 UTC. Both publishing and deployment
are push-only. GitHub can disable schedules in public repos after 60 days
without activity. [GitHub Actions notifications](https://docs.github.com/en/actions/concepts/workflows-and-actions/notifications-for-workflow-runs) · [GitHub schedule event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)

## Park

Parking deletes the VM, so Azure bills nothing. The Oracle buckets, the images
on ghcr.io and the GitHub secrets stay. Stop at any unexpected result.

On the operator's computer, turn off deploys and the uptime check, so a later
push to main doesn't try to reach a VM that's gone:

```sh
gh variable delete DEPLOY_HOST -R devinder-dev/snap
gh variable delete SNAP_UPTIME_URL -R devinder-dev/snap
gh workflow disable uptime.yml -R devinder-dev/snap
```

Copy the VM's private files to a private folder on the operator's computer:
`~/snap-deploy/.env`, `backup.env` and `deployed`, `~/edge/.env`, and
`~/.ssh/authorized_keys` (for the `snap-ci` line). Oracle never shows an S3
secret key again, so without these files a return needs new keys.

On the VM, stop the timers and the app, take the final backup and test it. A
good test downloads the same sha256 as the upload and exits 0, or 2 when no
photo snap was alive. Note the version ID marked `latest`; after parking, the
14-day lifecycle rule leaves only that version. Use the Compose array above
with the currently deployed SHA.

```sh
sudo systemctl disable --now snap-backup.timer snap-sweep.timer
flock -n ~/snap-deploy/deploy.lock "${compose[@]}" stop api worker
~/snap-deploy/bin/backup.sh
~/snap-deploy/bin/restore.sh versions | head -3
~/snap-deploy/bin/restore-test.sh "$version"
```

Clear the DuckDNS record. Azure gives a released IP address to another
customer, who would otherwise receive Snap's name. The token stays in the
root-only file and never appears on a command line:

```sh
sudo systemctl disable --now duckdns.timer
sudo sh -c '. /etc/duckdns.env; printf "url = \"https://www.duckdns.org/update?domains=%s&token=%s&clear=true\"\n" "$DUCKDNS_DOMAIN" "$DUCKDNS_TOKEN" | curl -fsS --config -'
```

From the server checkout, check that the plan removes the 8 resources, then
destroy them. The disk, the public IP, the SSH host keys and the certificates
go with the VM. Check the student credit the next day: Azure's cost analysis
should stop on the day of the destroy.

```sh
terraform -chdir=azure plan -destroy        # 8 to destroy
terraform -chdir=azure destroy
```

## Bring it back

Parking deleted the VM, so Snap always comes back on a new one, with a new IP
address and new SSH host keys. Keep uptime, CI deploys and the timers off until
the restore passes: a backup of an empty database would become `latest`, and
the real one would expire 14 days later.

1. Provision the VM and the edge as above. DuckDNS follows the new address once
   `/etc/duckdns.env` is filled in again. Compare the VM's SSH host key with its
   boot log before trusting it.
2. Install the scripts and files as in "Install, deploy and enable jobs", with
   the saved `.env`, `backup.env` and `snap-ci` key line. Skip that section's
   last block (deploy, seed-demo, timers): the restore below replaces it.
3. Restore the database and deploy, as below. Then check the demo accounts and
   a chat.
4. Enable the timers, run `bin/backup.sh` once and check that the new version is
   `latest`.
5. Pin the new host key in `DEPLOY_KNOWN_HOSTS`, set `DEPLOY_HOST` and
   `SNAP_UPTIME_URL` again, and run `gh workflow enable uptime.yml`.

Bring up **only Postgres** using the selected release files. On the new VM,
first put a trusted SHA's Compose and RabbitMQ files into
`~/snap-deploy/releases/$sha` using `git archive` from the trusted checkout.

```sh
cd ~/snap-deploy
export SNAP_SHA="$sha"
compose=(docker compose -p snap-prod --env-file .env -f "releases/$SNAP_SHA/compose.prod.yml")
"${compose[@]}" up -d --no-deps --wait postgres
bin/restore.sh versions
bin/restore.sh snap                 # Optional second argument: an older version ID.
bin/deploy.sh "$SNAP_SHA"
curl -fsS --retry 5 --retry-all-errors "https://$snap_host/health/ready"
```

If a failed version listing needs the OCI Console, continue with the chosen
ID or the current version. If recovering onto a non-empty volume, keep the
API and worker stopped and verify the archive before explicitly using
`bin/restore.sh --replace snap <version-id>`. The original database remains
available under the name reported by the script. After any recovery, check
known accounts, a chat and any unexpired photos before enabling the timers.
