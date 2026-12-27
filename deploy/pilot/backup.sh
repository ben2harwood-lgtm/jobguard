#!/usr/bin/env bash
# Nightly off-site backup, run on the HOST by cron at 02:30 UK (runbook section 3).
# For a consistent pair it stops web, API, worker and the object store for
# about a minute, takes the database dump and a copy of the stopped object
# volume (all versions and metadata), then starts them again. Both files are
# encrypted with age and copied to Cloudflare R2. Needs: docker, age, rclone.
set -euo pipefail
cd "$(dirname "$0")"
# PH-3 (review Q11 A13.6): never during a pilot update or recovery. They hold this lock, and the update's write freeze
# counts on no other script writing as the admin login (and this one stops and starts the apps).
mkdir -p backups && chmod 700 backups
exec 9>backups/.update.lock
flock -w 1800 9 || { echo "a pilot update or recovery has held the host lock for 30 minutes: no backup this time" >&2; exit 1; }
set -a; . ./.env; set +a
stamp=$(date -u +%Y%m%dT%H%MZ)
work=$(mktemp -d)
dc() { docker compose -f compose.yml --env-file .env "$@"; }
started=0
start_apps() { [ "$started" = 1 ] || { dc start objects api worker web front >/dev/null; started=1; }; }
trap 'start_apps; rm -rf "$work"' EXIT

dc stop front web worker api objects >/dev/null
# 1. Database: custom-format dump with the server's PG16 client tools.
dc exec -T postgres pg_dump -U "$PG_ADMIN_USER" -d "$PG_DATABASE" -Fc --no-password \
  | age -r "$BACKUP_AGE_RECIPIENT" > "$work/db-$stamp.dump.age"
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
