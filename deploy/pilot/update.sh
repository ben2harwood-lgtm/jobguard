#!/usr/bin/env bash
# PH-3: update the live pilot to the checked-out release. Run on the HOST from the repository checkout, after
# `git pull` at the release tag (runbook section 5, "Updates"). It:
#   1. holds a host lock (no second update can overlap), checks free disk space, keeps the image the running api
#      container uses as jobguard-pilot:previous, builds the new one and regenerates the front's Next route list;
#   2. stops the writers (front, web, worker, api), takes a pg_dump of jobguard_v2_local into deploy/pilot/backups,
#      restores it whole into a separate copy (jobguard_v2_update_check) on the same server and stamps that copy with
#      the dump's sha-256, the server identity and the time the dump was taken;
#   3. runs tools/v2/pilot-update.mjs, which checks the copy matches the live data row for row (then drops it),
#      refuses drift or an unknown migration, and applies only the migrations this database doesn't have yet, each
#      committed only after its security and firm-separation checks pass;
#   4. starts everything again on the new image (the start gate lets the apps start only after a finished update).
# If step 2 or 3 refuses or fails, the apps stay stopped: read the message. A failed update is recorded in the
# database and holds both the update and the apps until the dump is restored (runbook section 7). Every step has a
# time limit. Nightly off-site backups (backup.sh) are separate and keep running.
set -euo pipefail
cd "$(dirname "$0")"
dc() { docker compose -f compose.yml --env-file .env "$@"; }
# The same with a time limit (timeout runs programs, not shell functions): tdc <limit> <compose arguments>.
tdc() { local limit=$1; shift; timeout "$limit" docker compose -f compose.yml --env-file .env "$@"; }
admin=(-U jobguard_v2_admin)
copy=jobguard_v2_update_check
mkdir -p backups && chmod 700 backups
# One update at a time on this host (review A13.8); the lock goes when this script exits, however it exits.
exec 9>backups/.update.lock
flock -n 9 || { echo "another pilot update is running on this host" >&2; exit 1; }

# The dump and the restored copy each need about the database's size: refuse unless three times that, plus 2 GB,
# is free (review A13.15).
db_bytes=$(tdc 60 exec -T postgres psql "${admin[@]}" -d jobguard_v2_local -tAc "SELECT pg_database_size(current_database())")
free_bytes=$(( $(df --output=avail -k . | tail -1) * 1024 ))
if (( free_bytes < 3 * db_bytes + 2 * 1024 * 1024 * 1024 )); then
  echo "not enough free disk for the pre-update dump and its restored copy (free ${free_bytes} bytes, database ${db_bytes} bytes)" >&2
  exit 1
fi

timeout 120 bash next-api-routes.sh
# Keep the image the running api uses as jobguard-pilot:previous (review A13.14). When api isn't running (an earlier
# update failed and the apps were left stopped), previous already holds the last good image: leave it.
# Going back when the update refuses before applying anything:
#   docker image tag jobguard-pilot:previous jobguard-pilot:current && docker compose ... up -d
# (if it applied migrations, restore the dump as well: runbook section 7).
running=$(dc ps -q api)
if [[ -n "$running" ]]; then docker image tag "$(docker inspect --format '{{.Image}}' "$running")" jobguard-pilot:previous
else echo "api is not running: keeping jobguard-pilot:previous as it is"; fi
tdc 45m build api
tdc 5m stop front web worker api
stamp=$(date -u +%Y%m%dT%H%M%SZ)
# A one-time code for this run (review Q7): written into the copy's stamp only after the restore below finished
# whole, and given to the updater, which refuses a copy carrying any other run's code.
run=$(od -An -tx1 -N16 /dev/urandom | tr -d ' \n')
[[ "$run" =~ ^[0-9a-f]{32}$ ]] || { echo "could not make a run code" >&2; exit 1; }
taken=$(date -u +%Y-%m-%dT%H:%M:%SZ)
dump="backups/pre-update-$stamp.dump"
( umask 077; tdc 60m exec -T postgres pg_dump "${admin[@]}" -d jobguard_v2_local -Fc > "$dump" )
sha=$(sha256sum "$dump" | cut -d' ' -f1)
sysid=$(tdc 60 exec -T postgres psql "${admin[@]}" -d jobguard_v2_local -tAc "SELECT system_identifier FROM pg_control_system()")
# Restore the whole dump into a separate copy on the same server: a cut-off, corrupt or unrestorable file stops the
# update here. The update then compares the copy with the live database and drops it.
tdc 5m exec -T postgres dropdb "${admin[@]}" --if-exists "$copy"
tdc 5m exec -T postgres createdb "${admin[@]}" -T template0 "$copy"
tdc 60m exec -T postgres pg_restore "${admin[@]}" --exit-on-error --single-transaction -d "$copy" < "$dump"
tdc 60 exec -T postgres psql "${admin[@]}" -d "$copy" -v ON_ERROR_STOP=1 \
  -c "COMMENT ON DATABASE $copy IS 'pilot pre-update copy of jobguard_v2_local sha256=$sha sysid=$sysid taken=$taken run=$run'"
# As the host user who owns backups/ (mode 700), so the container can read the dump whoever runs this.
# The updater runs in a named container, removed on any exit (a timeout included), so its database work can't
# outlive this script; its own connections also carry lock and statement limits (review A13.8).
updater="jobguard-pilot-update-$stamp"
# Review Q7 A13.8: if the updater is stopped (time limit or anything else), its container is removed and any database
# session it left is ended (its connections are named jobguard-pilot-update), and a failure to do either is said
# out loud rather than hidden.
end_updater() {
  if docker ps -a -q --filter "name=^${updater}$" | grep -q .; then
    docker rm -f "$updater" >/dev/null 2>&1 || echo "WARNING: could not remove the updater container $updater: check 'docker ps -a'" >&2
  fi
  left=$(timeout 60 docker compose -f compose.yml --env-file .env exec -T postgres psql -U jobguard_v2_admin -d postgres -tAc \
    "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE application_name = 'jobguard-pilot-update' AND pid <> pg_backend_pid()" 2>/dev/null) \
    || { echo "WARNING: could not check for database sessions left by the updater: check pg_stat_activity" >&2; return; }
  [[ "${left:-0}" == 0 ]] || echo "ended ${left} database session(s) the updater left" >&2
}
trap end_updater EXIT
tdc 90m --profile bootstrap run --rm --name "$updater" --user "$(id -u):$(id -g)" bootstrap node tools/v2/pilot-update.mjs "$sysid" --backup "/backups/$(basename "$dump")" --run "$run"
tdc 10m up -d
echo "pilot updated; pre-update dump kept at deploy/pilot/$dump"
echo "pre-update dumps on this host (delete old ones by hand once the release has run for a week):"
ls -lh backups/pre-update-*.dump
