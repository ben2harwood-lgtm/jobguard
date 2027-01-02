#!/usr/bin/env bash
# PH-3 (review Q8 A13.5/A13.6): put the live pilot back exactly as it was before a failed or interrupted update
# (runbook section 5). Run on the HOST from the repository checkout, with the apps stopped (the start gate keeps them
# stopped after a failed update anyway). It takes no file name: tools/v2/pilot-recover.mjs reads which pre-update
# dump the failed update took from that update's own record, checks the file is that one byte for byte and that the
# server's roles haven't changed, restores it whole into a new database, checks it holds exactly the rows and the
# security objects the update recorded and passes the firm-separation checks, and only then swaps it in as
# jobguard_v2_local, keeping the failed database as jobguard_v2_failed_<time>. Then the apps start again on the image
# they ran before the update (jobguard-pilot:previous), and only on that one. If it only lifted a write freeze a stopped
# run left (nothing restored), no image changes and the apps stay stopped: run update.sh again (review BA29).
# If it refuses, nothing was swapped: read the message.
# Review Q12: if work was committed after the update's dump by a session other than the update's own, it refuses and
# writes that work to backups/later-writes-update-<id>-<sha>.txt; run it again with --accept-later-writes <sha> only
# once a person has looked at that file and accepts losing it (runbook section 5).
if (( $# )) && ! [[ $# -eq 2 && "$1" == --accept-later-writes && "$2" =~ ^[0-9a-f]{64}$ ]]; then
  echo "usage: recover.sh [--accept-later-writes <the sha-256 a refusal printed>]" >&2; exit 2
fi
set -euo pipefail
cd "$(dirname "$0")"
source ./update-cleanup.sh
tdc() { local limit=$1; shift; timeout -k 10 "$limit" docker compose -f compose.yml --env-file .env "$@"; }
admin=(-U jobguard_v2_admin)
mkdir -p backups && chmod 700 backups
exec 9>backups/.update.lock
flock -n 9 || { echo "another pilot update or recovery is running on this host" >&2; exit 1; }

# The restore needs about the database's size again: refuse unless twice that, plus 2 GB, is free.
db_bytes=$(tdc 60 exec -T postgres psql "${admin[@]}" -d jobguard_v2_local -tAc "SELECT pg_database_size(current_database())")
free_bytes=$(( $(df --output=avail -k . | tail -1) * 1024 ))
if (( free_bytes < 2 * db_bytes + 2 * 1024 * 1024 * 1024 )); then
  echo "not enough free disk to restore the pre-update dump (free ${free_bytes} bytes, database ${db_bytes} bytes)" >&2
  exit 1
fi
tdc 5m stop front web worker api
sysid=$(tdc 60 exec -T postgres psql "${admin[@]}" -d postgres -tAc "SELECT system_identifier FROM pg_control_system()")
updater="jobguard-pilot-recover-$(date -u +%Y%m%dT%H%M%SZ)"
trap 'end_updater "$updater" || true' EXIT
rm -f backups/.recover-outcome
tdc 120m --profile bootstrap run --rm --name "$updater" --user "$(id -u):$(id -g)" bootstrap node tools/v2/pilot-recover.mjs "$sysid" --backup-dir /backups "$@"
end_updater "$updater" || { echo "not starting the apps: the recovery's container or database sessions could not be confirmed gone (see above); the database may already be restored: then start the apps only on the image from before the update (docker image tag jobguard-pilot:previous jobguard-pilot:current, then up -d), never on jobguard-pilot:current as it is (runbook section 5)" >&2; exit 1; }
trap - EXIT
# Review BA29: what happens next depends on what the recovery did, which it writes to backups/.recover-outcome.
outcome=$(cat backups/.recover-outcome 2>/dev/null || true)
rm -f backups/.recover-outcome
case "$outcome" in
  unfrozen)
    # Nothing was restored: the database is as the stopped update or recovery left it after its last change (or before
    # its first), only the write freeze was lifted. Which image fits it is the update's call, so neither image is
    # touched and the apps stay stopped: update.sh again finishes the update, or finds nothing to do, and starts them.
    echo "nothing was restored (only the write freeze a stopped run left was lifted): the apps stay stopped and no image was changed; run deploy/pilot/update.sh again to finish the update and start them"
    exit 0 ;;
  restored) ;;
  *) echo "not starting the apps: the recovery did not say what it did (backups/.recover-outcome is missing or unexpected: '${outcome}'); the database may already be restored: then start the apps only on the image from before the update (docker image tag jobguard-pilot:previous jobguard-pilot:current, then up -d), never on jobguard-pilot:current as it is (runbook section 5)" >&2; exit 1 ;;
esac
# The database is as it was before the update, so the apps go back to the image they ran then, and only that one:
# with no jobguard-pilot:previous (or no answer from docker) they stay stopped, never on the failed release.
# Every docker call is time-limited with a hard kill after it (review Q9 A13.8): a stalled daemon can't hold this.
if ! timeout -k 5 60 docker image inspect jobguard-pilot:previous >/dev/null 2>&1; then
  echo "not starting the apps: the database was restored, but the image from before the update (jobguard-pilot:previous) is missing or docker did not answer; jobguard-pilot:current may be the failed release: put the image from before the update back as jobguard-pilot:previous, then docker image tag jobguard-pilot:previous jobguard-pilot:current and up -d (runbook section 5)" >&2
  exit 1
fi
timeout -k 5 60 docker image tag jobguard-pilot:previous jobguard-pilot:current ||
  { echo "not starting the apps: tagging jobguard-pilot:previous as current failed; the database may already be restored: then start the apps only on the image from before the update (docker image tag jobguard-pilot:previous jobguard-pilot:current, then up -d), never on jobguard-pilot:current as it is (runbook section 5)" >&2; exit 1; }
tdc 10m up -d || { echo "starting the apps failed after the restore; jobguard-pilot:current is now the image from before the update: run up -d again (runbook section 5)" >&2; exit 1; }
echo "pilot recovered; the database as the failed update left it is kept (see the line above), delete it by hand once looked into"
