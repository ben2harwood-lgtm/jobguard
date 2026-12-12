#!/usr/bin/env bash
# Nightly off-site backup: database dump + photo/proof files, encrypted with
# age, copied to Cloudflare R2. Run by cron at 02:30 UK (see runbook).
# Needs on the host: docker, age, rclone. Restore steps: runbook section 6.
set -euo pipefail
cd "$(dirname "$0")"
set -a; . ./.env; set +a
stamp=$(date -u +%Y%m%dT%H%MZ)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
dc() { docker compose -f compose.yml --env-file .env "$@"; }

# 1. Database: custom-format dump from the server's own PG16 client tools.
dc exec -T postgres pg_dump -U "$PG_ADMIN_USER" -d "$PG_DATABASE" -Fc --no-password \
  | age -r "$BACKUP_AGE_RECIPIENT" > "$work/db-$stamp.dump.age"
# 2. Object store: tar of the MinIO data volume (versioned bucket files).
dc exec -T objects tar -C /bitnami/minio/data -cf - . \
  | age -r "$BACKUP_AGE_RECIPIENT" > "$work/objects-$stamp.tar.age"

export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare \
  RCLONE_CONFIG_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" \
  RCLONE_CONFIG_R2_ENDPOINT="https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com"
rclone copy "$work" "r2:$R2_BUCKET/nightly/" --s3-no-check-bucket
# Monthly copy kept for a year (R2 lifecycle rules delete nightly after 35 days, monthly after 400).
if [ "$(date -u +%d)" = "01" ]; then rclone copy "$work" "r2:$R2_BUCKET/monthly/" --s3-no-check-bucket; fi
echo "backup ok $stamp $(du -sh "$work" | cut -f1)"
