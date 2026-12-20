# Pilot restore drill (FM-R1)

A second person, not the one who built the pilot server, restores last night's backup into a scratch copy on the pilot
server and checks it. Run it once before the first real builder signs in, then monthly. It takes about 30 minutes, most
of it waiting.

The drill never changes the live database. It reads live through a read-only connection, and it refuses to restore
into the live server or into any database that is marked pilot and already holds jobs.

You need: SSH to the pilot server as root, the `age` private key from Ben's password manager, and this repository at
the pilot's release tag in `/srv/jobguard`.

## 0. Once per server: the tools

```sh
apt install postgresql-client-16          # the same major version as the pilot's PostgreSQL
# Node and the database driver, taken from the pilot image so the versions match the app:
docker create --name drill-tools jobguard-pilot:current
rm -rf /root/drill-app && mkdir /root/drill-app && docker cp drill-tools:/app/. /root/drill-app/
docker cp drill-tools:/usr/local/bin/node /root/drill-app/node
docker rm drill-tools
```

Repeat the `docker` lines after each release, so `/root/drill-app` matches the running app.

## 1. Fetch and decrypt the newest backup pair

```sh
cd /srv/jobguard/deploy/pilot && set -a && . ./.env && set +a
export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare \
  RCLONE_CONFIG_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
  RCLONE_CONFIG_R2_ENDPOINT="https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com"
rclone lsf "r2:$R2_BUCKET/nightly/" | sort | tail -2      # the newest db-<stamp> and objects-<stamp>
STAMP=20261220T0230Z                                       # the stamp from those two names
mkdir -p /root/restore && rclone copy "r2:$R2_BUCKET/nightly/" /root/restore/ --include "*-$STAMP.*"
cd /root/restore
age -d -i - db-$STAMP.dump.age > db.dump                   # paste the key, then Ctrl-D
age -d -i - objects-$STAMP.tar.age > objects.tar
history -c
```

The list of stored files (photos and proofs) from the object backup, without starting anything:

```sh
tar -tf objects.tar | sed -n "s#^\./$S3_BUCKET/\(.*\)/xl\.meta\$#\1#p" | sort -u > objects.txt
```

## 2. Start an empty scratch server and bootstrap it

```sh
cd /srv/jobguard
R="docker compose -p jobguard-restore -f deploy/pilot/compose.yml --env-file deploy/pilot/.env"
$R up -d postgres
SCRATCH_ID=$($R exec -T postgres psql -U jobguard_v2_admin -d jobguard_v2_local -tAc "SELECT system_identifier FROM pg_control_system()")
$R run --rm bootstrap node tools/v2/pilot-bootstrap.mjs "$SCRATCH_ID"
```

The bootstrap makes the roles (they are not in the dump) with the same passwords as live. The scratch database is
marked pilot but holds no jobs, so the drill may replace it. Do not start `front`, `tunnel`, `web`, `api` or `worker`
in this project: nothing may send mail or texts from the copy.

## 3. Run the drill

```sh
ip() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"; }
P="docker compose -p jobguard-pilot -f deploy/pilot/compose.yml --env-file deploy/pilot/.env"
LIVE=$(ip "$($P ps -q postgres)"); SCRATCH=$(ip "$($R ps -q postgres)")
PW=$(grep '^PG_ADMIN_PASSWORD=' deploy/pilot/.env | cut -d= -f2-)
/root/drill-app/node /root/drill-app/tools/v2/pilot-restore-drill.mjs \
  --scratch "postgresql://jobguard_v2_admin:$PW@$SCRATCH:5432/jobguard_v2_local" \
  --live "postgresql://jobguard_v2_admin:$PW@$LIVE:5432/jobguard_v2_local" \
  --dump /root/restore/db.dump --backup-at "$STAMP" --objects /root/restore/objects.txt \
  --report-dir /srv/jobguard/restore-drills
```

It prints the report and saves it as `restore-drills/restore-drill-<time>.md`. Exit code 0 means every check passed.
1 means a check failed (the report says which). 2 means it refused or could not run (the message says why).

## 4. Read the report

Checks (all must PASS):

- every constraint is VALID and no row breaks a foreign key;
- no sequence would hand out an id already used;
- row security, firm policies, grants, definer routines and triggers are the same as live;
- every row recorded up to the backup time is on the copy, with the same pence totals. Rows deleted on live since the
  backup are listed as a note, not a failure.

In flight at the backup time (what a real recovery would have to deal with):

- **Outbox actions a restart would send.** Any of them "already finished on live" would reach the customer twice.
  In a real recovery, cancel those before starting the worker.
- **Queued graphile jobs.** These run again when the worker starts.
- **Stored objects with no row:** an upload that finished after the database dump. **Rows whose object is missing:**
  a photo or proof the copy points at but the object backup lacks. Both should be 0 or explained.
  With `--objects`, a row whose object key is missing fails the drill. The check compares keys only: it does not
  restore the objects or compare their bytes or versions.
- **Invoices and payments recorded on live after the backup:** what a recovery from this backup would lose and
  someone would have to re-enter.

The restore time and the data-loss window (the newest live row minus the backup time) are at the top.

## 5. Clean up and record

```sh
$R down -v
rm -rf /root/restore
```

Send the report to the coordinator. Keep it in `restore-drills/` on the server and in the project's restore-drill
notes, with the date, who ran it, the restore time and the result. If a check failed, stop: the pilot does not
start (or continue) until the cause is found and a new drill passes.
