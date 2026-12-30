#!/usr/bin/env bash
# Nightly off-site backup, run on the HOST by cron at 02:30 UK (runbook section 3).
# For a consistent set it stops front, web, API, worker and the object store
# (about 20 s on an empty pilot, longer as data grows), takes the database dump, the restore check list (restore-check.sql, objects-list.sh)
# and a copy of the stopped object volume (all versions and metadata), then starts
# them again. All three files are encrypted with age and copied to Cloudflare R2.
# Needs: docker, age, rclone.
set -euo pipefail
cd "$(dirname "$0")"
# PH-3 (review Q11 A13.6): never during a pilot update or recovery. They hold this lock, and the update's write freeze
# counts on no other script writing as the admin login (and this one stops and starts the apps).
mkdir -p backups && chmod 700 backups
exec 9>backups/.update.lock
flock -w 1800 9 || { echo "a pilot update or recovery has held the host lock for 30 minutes: no backup this time" >&2; exit 1; }
set -a; . ./.env; set +a
stamp=$(date -u +%Y%m%dT%H%MZ)
dc() { docker compose -f compose.yml --env-file .env "$@"; }
# Recovery can release the host lock with the writers deliberately stopped.
# Never install the restart trap unless every service it would start is running.
running=$(dc ps --services --status running)
for service in objects api worker web front; do
  grep -Fxq "$service" <<< "$running" || { echo "backup refused: $service was not running" >&2; exit 1; }
done
work=$(mktemp -d)
started=0
start_apps() { [ "$started" = 1 ] || { dc start objects api worker web front >/dev/null; started=1; }; }
trap 'start_apps; rm -rf "$work"' EXIT

dc stop front web worker api objects >/dev/null
# 1. Database: custom-format dump with the server's PG16 client tools.
dc exec -T postgres pg_dump -U "$PG_ADMIN_USER" -d "$PG_DATABASE" -Fc --no-password \
  | age -r "$BACKUP_AGE_RECIPIENT" > "$work/db-$stamp.dump.age"
# 1b. What a restore must bring back, taken while nothing writes, so runbook section 7 can prove a restored copy is
#     this backup, whole: row counts and row hashes per table and the sequences (restore-check.sql), then every
#     stored file of the stopped object store with its sha256 (objects-list.sh). Review Q4 B7.11b: each half is
#     its own checked command (a failed query or listing stops the backup), and each must end with its count line,
#     before the list is encrypted. The plain list is hashes and counts only, in this run's mode-700 work folder.
dc exec -T postgres psql -X -q -A -t -v ON_ERROR_STOP=1 -U "$PG_ADMIN_USER" -d "$PG_DATABASE" < restore-check.sql > "$work/check.db"
dc run --rm --no-deps -T --entrypoint sh objects -s < objects-list.sh > "$work/check.objects"
tail -1 "$work/check.db" | grep -Eq '^tables-total [1-9][0-9]*$' || { echo "restore check list: database half incomplete" >&2; exit 1; }
tail -1 "$work/check.objects" | grep -Eq '^objects-total [1-9][0-9]*$' || { echo "restore check list: objects half incomplete" >&2; exit 1; }
cat "$work/check.db" "$work/check.objects" | age -r "$BACKUP_AGE_RECIPIENT" > "$work/check-$stamp.txt.age"
rm -f "$work/check.db" "$work/check.objects"
# 2. Object store: the stopped MinIO volume, read by a throwaway container.
dc run --rm --no-deps -T --entrypoint tar objects -C /bitnami/minio/data -cf - . \
  | age -r "$BACKUP_AGE_RECIPIENT" > "$work/objects-$stamp.tar.age"
start_apps

export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare \
  RCLONE_CONFIG_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
  RCLONE_CONFIG_R2_ENDPOINT="https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com"
rclone copy "$work" "r2:$R2_BUCKET/nightly/" --s3-no-check-bucket
# Monthly copy kept for a year (R2 lifecycle: nightly/ deleted after 35 days, monthly/ after 400).
if [ "$(date -u +%d)" = "01" ]; then rclone copy "$work" "r2:$R2_BUCKET/monthly/" --s3-no-check-bucket; fi
echo "backup ok $stamp $(du -sh "$work" | cut -f1)"
