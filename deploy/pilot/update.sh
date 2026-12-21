#!/usr/bin/env bash
# PH-3: update the live pilot to the checked-out release. Run on the HOST from the repository checkout, after
# `git pull` at the release tag (runbook section 5, "Updates"). It:
#   1. keeps the running image as jobguard-pilot:previous, builds the new one, regenerates the front's Next route list;
#   2. stops the writers (front, web, worker, api), takes a pg_dump of jobguard_v2_local into deploy/pilot/backups and
#      reads it back whole with pg_restore;
#   3. runs tools/v2/pilot-update.mjs, which checks that dump, refuses drift or an unknown migration, and applies only
#      the migrations this database doesn't have yet (none: it changes nothing);
#   4. starts everything again on the new image.
# If step 3 refuses or fails, the apps stay stopped: read the message, and restore the dump if a migration failed
# part-way (runbook section 7). Nightly off-site backups (backup.sh) are separate and keep running.
set -euo pipefail
cd "$(dirname "$0")"
dc() { docker compose -f compose.yml --env-file .env "$@"; }
stamp=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p backups && chmod 700 backups

bash next-api-routes.sh
# Keep the running image as jobguard-pilot:previous. If the update refuses before applying anything, going back is:
#   docker image tag jobguard-pilot:previous jobguard-pilot:current && docker compose ... up -d
# (if it applied migrations, restore the dump as well: runbook section 7).
if docker image inspect jobguard-pilot:current >/dev/null 2>&1; then docker image tag jobguard-pilot:current jobguard-pilot:previous; fi
dc build api
dc stop front web worker api
dump="backups/pre-update-$stamp.dump"
( umask 077; dc exec -T postgres pg_dump -U jobguard_v2_admin -d jobguard_v2_local -Fc > "$dump" )
# Read the whole dump back with the server's own pg_restore: a cut-off or corrupt file stops the update here.
dc exec -T postgres pg_restore --file=/dev/null < "$dump"
sysid=$(dc exec -T postgres psql -U jobguard_v2_admin -d jobguard_v2_local -tAc "SELECT system_identifier FROM pg_control_system()")
dc --profile bootstrap run --rm bootstrap node tools/v2/pilot-update.mjs "$sysid" --backup "/backups/$(basename "$dump")"
dc up -d
echo "pilot updated; pre-update dump kept at deploy/pilot/$dump"
