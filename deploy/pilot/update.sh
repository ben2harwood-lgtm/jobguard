#!/usr/bin/env bash
# PH-3: update the live pilot to the checked-out release. Run on the HOST from the repository checkout, after
# `git pull` at the release tag (runbook section 5, "Updates"). It:
#   1. holds a host lock (no second update or recovery can overlap), checks free disk space, keeps the image the
#      running api container uses as jobguard-pilot:previous, builds the new one (which must carry the PostgreSQL 16
#      client tools) and regenerates the front's Next route list;
#   2. stops the writers (front, web, worker, api);
#   3. runs tools/v2/pilot-update.mjs, which takes the pre-update pg_dump of jobguard_v2_local itself into
#      deploy/pilot/backups, restores that file whole into a separate copy (jobguard_v2_update_check) and checks the
#      copy matches the live data row for row and in its structure and security (then drops it), records the dump in
#      the update's state row, refuses drift or an unknown migration, and applies only the migrations this database
#      doesn't have yet, each committed only after its security and firm-separation checks pass;
#   4. confirms the updater's container and database sessions are gone, then starts everything again on the new image
#      (the start gate lets the apps start only after a finished update).
# If step 3 refuses or fails, the apps stay stopped: read the message. A failed update is recorded in the database
# and holds both the update and the apps until deploy/pilot/recover.sh has put the database back as it was before
# (runbook section 5). Every step has a time limit. Nightly off-site backups (backup.sh) are separate.
set -euo pipefail
cd "$(dirname "$0")"
# end_updater (review Q8 A13.8): removes the updater container and ends its database sessions, every step time-limited.
source ./update-cleanup.sh
# The same with a time limit (timeout runs programs, not shell functions): tdc <limit> <compose arguments>.
tdc() { local limit=$1; shift; timeout -k 10 "$limit" docker compose -f compose.yml --env-file .env "$@"; }
admin=(-U jobguard_v2_admin)
mkdir -p backups && chmod 700 backups
# One update or recovery at a time on this host (review A13.8); the lock goes when this script exits, however it exits.
exec 9>backups/.update.lock
flock -n 9 || { echo "another pilot update or recovery is running on this host" >&2; exit 1; }

# The dump and the restored copy each need about the database's size: refuse unless three times that, plus 2 GB,
# is free (review A13.15).
db_bytes=$(tdc 60 exec -T postgres psql "${admin[@]}" -d jobguard_v2_local -tAc "SELECT pg_database_size(current_database())")
free_bytes=$(( $(df --output=avail -k . | tail -1) * 1024 ))
if (( free_bytes < 3 * db_bytes + 2 * 1024 * 1024 * 1024 )); then
  echo "not enough free disk for the pre-update dump and its restored copy (free ${free_bytes} bytes, database ${db_bytes} bytes)" >&2
  exit 1
fi

timeout -k 5 120 bash next-api-routes.sh
# Keep the image the running api uses as jobguard-pilot:previous (review A13.14). When api isn't running (an earlier
# update failed and the apps were left stopped), previous already holds the last good image: leave it.
# Going back when the update refuses before applying anything:
#   docker image tag jobguard-pilot:previous jobguard-pilot:current && docker compose ... up -d
# (if it applied migrations, run deploy/pilot/recover.sh instead: runbook section 5).
running=$(timeout -k 5 60 docker compose -f compose.yml --env-file .env ps -q api)
if [[ -n "$running" ]]; then timeout -k 5 60 docker image tag "$(timeout -k 5 60 docker inspect --format '{{.Image}}' "$running")" jobguard-pilot:previous
else echo "api is not running: keeping jobguard-pilot:previous as it is"; fi
tdc 45m build api
# Review Q8 A13.5/A13.6: the updater dumps and restores with the image's own PostgreSQL 16 client tools. Checked
# before anything stops: an image without them (built before deploy/pilot/Dockerfile carried them) is refused here.
tools=$(tdc 5m --profile bootstrap run --rm --no-deps -T bootstrap sh -c 'pg_dump --version && pg_restore --version' 2>&1) || tools="none: $tools"
grep -Eq '^pg_dump \(PostgreSQL\) 16\.' <<<"$tools" && grep -Eq '^pg_restore \(PostgreSQL\) 16\.' <<<"$tools" ||
  { echo "the new image has no PostgreSQL 16 client tools ($tools): nothing was stopped or changed" >&2; exit 1; }
tdc 5m stop front web worker api
stamp=$(date -u +%Y%m%dT%H%M%SZ)
sysid=$(tdc 60 exec -T postgres psql "${admin[@]}" -d jobguard_v2_local -tAc "SELECT system_identifier FROM pg_control_system()")
# As the host user who owns backups/ (mode 700), so the updater can write its dump there whoever runs this.
# The updater runs in a named container, removed on any exit (a timeout included), so its database work can't
# outlive this script; its own connections also carry lock and statement limits (review A13.8).
updater="jobguard-pilot-update-$stamp"
# If anything below stops this script, the container is removed and its sessions ended (review Q8 A13.8).
trap 'end_updater "$updater" || true' EXIT
tdc 90m --profile bootstrap run --rm --name "$updater" --user "$(id -u):$(id -g)" bootstrap node tools/v2/pilot-update.mjs "$sysid" --backup-dir /backups
# The apps start only once nothing of the updater is left.
end_updater "$updater" || { echo "not starting the apps: the updater's container or database sessions could not be confirmed gone (see above)" >&2; exit 1; }
trap - EXIT
tdc 10m up -d
echo "pilot updated; the pre-update dump is kept in deploy/pilot/backups"
echo "pre-update dumps on this host (delete old ones by hand once the release has run for a week):"
ls -lh backups/pre-update-*.dump
