#!/usr/bin/env bash
# PH-6 (review B7, Q4): runbook section 7 step 10, the only step of a restore that replaces live data.
# Run on the server from /srv/jobguard, as root, after steps 1 to 9 passed on the scratch project:
#   sudo deploy/pilot/restore-cutover.sh <stamp>              cut over to the checked scratch copy
#   sudo deploy/pilot/restore-cutover.sh --rollback <stamp>   put the kept live data back (after a cutover)
#
# What it guarantees, in order, and it stops at the first thing that fails:
#   1. Volume identities. Each volume is found by its compose labels (project + volume) AND by the mount of that
#      project's own container; both must name the same, existing volume. Exactly one per project, the scratch and
#      live ones must differ, and the safety-copy names must not exist yet. A volume is never named by hand, so a
#      wrong name cannot make Docker create an empty one.
#   2. Nothing empty. The scratch and live database volumes must hold a Postgres data directory (pgdata-v2/PG_VERSION)
#      and both object volumes MinIO's .minio.sys, or nothing is touched.
#   3. Both stacks stopped, and no container (from any project) still using any of the four volumes.
#   4. Both live volumes copied to <volume>_before_<stamp> and each copy checked against the original (every
#      path, type, mode, owner and every file's sha256) BEFORE either live volume is changed.
#   5. Only then each live volume is replaced from the scratch copy and checked against it the same way. If anything
#      fails from here on, both live volumes are put back from the checked safety copies (and checked again), and
#      the apps stay stopped.
#   6. The apps start only after both replacements check out, with a time limit on every wait.
# Every docker step has a time limit (CUTOVER_STEP_TIMEOUT seconds, default 1800; start-up waits 300 s), and a
# helper container left by a timeout is removed. The _before_ volumes are never deleted here.
set -Eeuo pipefail
umask 077

LIVE=jobguard-pilot
SCRATCH=jobguard-restore
ENV_FILE=deploy/pilot/.env
COMPOSE_FILE=deploy/pilot/compose.yml
IMG=postgres:16.10-alpine # compose's database image: already on the server, nothing new is pulled
STEP_TIMEOUT=${CUTOVER_STEP_TIMEOUT:-1800}
WAIT_TIMEOUT=${CUTOVER_WAIT_TIMEOUT:-300}
# Local rehearsal only (never on the server): stop just before the apps start.
NO_START=${CUTOVER_NO_START:-}

die() { echo "restore-cutover: $*" >&2; exit 1; }
say() { echo "restore-cutover: $*"; }

mode=cutover
if [ "${1:-}" = --rollback ]; then mode=rollback; shift; fi
S=${1:-}
[[ "$S" =~ ^[0-9]{8}T[0-9]{4}Z$ ]] || die "usage: $0 [--rollback] <stamp like 20261231T0230Z>"
[ -f "$COMPOSE_FILE" ] && [ -f "$ENV_FILE" ] || die "run from /srv/jobguard (needs $COMPOSE_FILE and $ENV_FILE)"
command -v timeout >/dev/null || die "timeout (coreutils) is missing"

dc() { local p=$1; shift; timeout "$STEP_TIMEOUT" docker compose -p "$p" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }

# One helper container per step, always named, so a timeout can remove it (a killed `docker run` client
# leaves its container running).
helper_n=0
vrun() {
  helper_n=$((helper_n + 1))
  local name="jobguard-cutover-$$-$helper_n" rc=0
  timeout "$STEP_TIMEOUT" docker run --rm --name "$name" --network none "$@" || rc=$?
  if [ "$rc" -ne 0 ]; then docker rm -f "$name" >/dev/null 2>&1 || true; fi
  return "$rc"
}

# The volume mounted at $3 in project $1's container for service $2, which must also be the only volume the compose
# labels give for that project and volume key ($4). Prints its name.
resolve_volume() {
  local project=$1 service=$2 dest=$3 key=$4 by_label by_mount cid
  by_label=$(docker volume ls -q --filter "label=com.docker.compose.project=$project" \
    --filter "label=com.docker.compose.volume=$key")
  [ -n "$by_label" ] || die "project $project has no $key volume"
  [ "$(printf '%s\n' "$by_label" | wc -l)" -eq 1 ] || die "project $project has more than one $key volume: $by_label"
  cid=$(dc "$project" ps --all -q "$service")
  [ -n "$cid" ] && [ "$(printf '%s\n' "$cid" | wc -l)" -eq 1 ] || die "project $project has no single $service container"
  by_mount=$(docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$dest\"}}{{.Name}}{{end}}{{end}}" "$cid")
  [ "$by_mount" = "$by_label" ] || die "project $project: $service mounts '$by_mount' at $dest, labels say '$by_label'"
  docker volume inspect "$by_label" >/dev/null || die "volume $by_label is gone"
  printf '%s\n' "$by_label"
}

# Must exist (checked already) and hold what its service writes.
require_filled() {
  local vol=$1 marker=$2
  vrun -v "$vol:/v:ro" "$IMG" test -e "/v/$marker" || die "volume $vol has no $marker: refusing (empty or wrong volume)"
}

# Every path with its type, mode and owner, then every file's sha256 (no file contents). Exits non-zero if any part
# fails, so a half listing never compares equal.
manifest() {
  vrun -v "$1:/v:ro" "$IMG" sh -euc '
    cd /v
    find . -mindepth 1 -exec stat -c "%F|%a|%u|%g|%n" {} + > /tmp/paths
    find . -type f -exec sha256sum {} + > /tmp/sums
    [ -s /tmp/paths ]
    LC_ALL=C sort /tmp/paths
    LC_ALL=C sort -k2 /tmp/sums'
}

copy_into() { # copy_into <from volume> <to volume>, replacing everything in <to>
  vrun -v "$1:/from:ro" -v "$2:/to" "$IMG" sh -euc 'find /to -mindepth 1 -delete; cp -a /from/. /to/'
}

check_same() { # check_same <expected manifest file> <volume> <what>
  local got
  got=$(mktemp)
  manifest "$2" > "$got" || { rm -f "$got"; return 1; }
  if ! cmp -s "$1" "$got"; then
    echo "restore-cutover: $3 does not match:" >&2
    diff "$1" "$got" | head -20 >&2 || true
    rm -f "$got"
    return 1
  fi
  rm -f "$got"
}

stop_all() {
  local p
  for p in "$@"; do dc "$p" stop || die "could not stop project $p"; say "stopped project $p at $(date -u +%Y-%m-%dT%H:%M:%SZ)"; done
  local v users
  for v in "${VOLS[@]}"; do
    users=$(docker ps -q --filter "volume=$v")
    [ -z "$users" ] || die "volume $v is still in use by running container(s) $users"
  done
}

start_live() {
  if [ -n "$NO_START" ]; then say "CUTOVER_NO_START set: apps left stopped"; return 0; fi
  local w=(--wait --wait-timeout "$WAIT_TIMEOUT")
  dc "$LIVE" up -d "${w[@]}" postgres objects \
    && dc "$LIVE" up -d "${w[@]}" api web \
    && dc "$LIVE" up -d worker \
    && dc "$LIVE" up -d "${w[@]}" front tunnel \
    || die "data is in place and checked, but the apps did not all start: see 'docker compose -p $LIVE ps' and the logs. To go back to the old data: sudo $0 --rollback $S"
}

declare -A LIVE_VOL SCRATCH_VOL BEFORE_VOL
KEYS=(pgdata objects)
declare -A SERVICE=([pgdata]=postgres [objects]=objects)
declare -A DEST=([pgdata]=/var/lib/postgresql/data [objects]=/bitnami/minio/data)
declare -A MARKER=([pgdata]=pgdata-v2/PG_VERSION [objects]=.minio.sys)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# ---- 1 + 2: identities and contents, before anything changes ----
for k in "${KEYS[@]}"; do
  LIVE_VOL[$k]=$(resolve_volume "$LIVE" "${SERVICE[$k]}" "${DEST[$k]}" "$k")
  BEFORE_VOL[$k]="${LIVE_VOL[$k]}_before_$S"
  if [ "$mode" = cutover ]; then
    SCRATCH_VOL[$k]=$(resolve_volume "$SCRATCH" "${SERVICE[$k]}" "${DEST[$k]}" "$k")
    [ "${SCRATCH_VOL[$k]}" != "${LIVE_VOL[$k]}" ] || die "scratch and live $k are the same volume (${LIVE_VOL[$k]})"
    ! docker volume inspect "${BEFORE_VOL[$k]}" >/dev/null 2>&1 || die "${BEFORE_VOL[$k]} already exists: an earlier cutover with this stamp? Look before going on"
  else
    docker volume inspect "${BEFORE_VOL[$k]}" >/dev/null 2>&1 || die "no ${BEFORE_VOL[$k]} to roll back to"
  fi
done
VOLS=("${LIVE_VOL[@]}")
if [ "$mode" = cutover ]; then VOLS+=("${SCRATCH_VOL[@]}"); else VOLS+=("${BEFORE_VOL[@]}"); fi
for k in "${KEYS[@]}"; do
  require_filled "${LIVE_VOL[$k]}" "${MARKER[$k]}"
  if [ "$mode" = cutover ]; then require_filled "${SCRATCH_VOL[$k]}" "${MARKER[$k]}"; else require_filled "${BEFORE_VOL[$k]}" "${MARKER[$k]}"; fi
done
for k in "${KEYS[@]}"; do
  if [ "$mode" = cutover ]; then say "$k: live ${LIVE_VOL[$k]} <- scratch ${SCRATCH_VOL[$k]} (old kept as ${BEFORE_VOL[$k]})"
  else say "$k: live ${LIVE_VOL[$k]} <- kept ${BEFORE_VOL[$k]}"; fi
done

# ---- rollback mode: put the kept copies back, checked ----
if [ "$mode" = rollback ]; then
  stop_all "$LIVE"
  for k in "${KEYS[@]}"; do
    manifest "${BEFORE_VOL[$k]}" > "$work/$k.before" || die "could not list ${BEFORE_VOL[$k]}"
    copy_into "${BEFORE_VOL[$k]}" "${LIVE_VOL[$k]}" || die "copy back of $k failed; ${BEFORE_VOL[$k]} is untouched, run this again"
    check_same "$work/$k.before" "${LIVE_VOL[$k]}" "live $k after rollback" || die "live $k is not the kept copy; ${BEFORE_VOL[$k]} is untouched, run this again"
  done
  say "rolled back: both live volumes are the kept copies again"
  start_live
  say "done"
  exit 0
fi

# ---- 3: stop both stacks ----
stop_all "$SCRATCH" "$LIVE"

# ---- 4: safety copies of BOTH live volumes, checked, before either is changed ----
for k in "${KEYS[@]}"; do
  manifest "${LIVE_VOL[$k]}" > "$work/$k.old" || die "could not list live $k; nothing changed"
  manifest "${SCRATCH_VOL[$k]}" > "$work/$k.new" || die "could not list scratch $k; nothing changed"
  docker volume create --label "jobguard.pilot.kept-from=${LIVE_VOL[$k]}" --label "jobguard.pilot.stamp=$S" \
    "${BEFORE_VOL[$k]}" >/dev/null || die "could not create ${BEFORE_VOL[$k]}; live data not changed"
  copy_into "${LIVE_VOL[$k]}" "${BEFORE_VOL[$k]}" \
    || die "safety copy of $k failed (disk full?); live data not changed. Free space, remove ${BEFORE_VOL[$k]} and run again"
  check_same "$work/$k.old" "${BEFORE_VOL[$k]}" "safety copy of $k" \
    || die "safety copy of $k is not the live data; live data not changed. Remove ${BEFORE_VOL[$k]} and run again"
  say "$k: safety copy checked"
done

# ---- 5: replace, checked; any failure puts both back ----
rollback_now() {
  trap - ERR
  echo "restore-cutover: replacing failed; putting the old live data back from the checked safety copies" >&2
  local k ok=1
  for k in "${KEYS[@]}"; do
    if copy_into "${BEFORE_VOL[$k]}" "${LIVE_VOL[$k]}" && check_same "$work/$k.old" "${LIVE_VOL[$k]}" "live $k after putting it back"; then
      echo "restore-cutover: $k is back as it was" >&2
    else
      ok=0; echo "restore-cutover: $k could NOT be put back; its old data is safe in ${BEFORE_VOL[$k]}" >&2
    fi
  done
  [ "$ok" = 1 ] && die "cutover undone; the apps are stopped. Start them with the start-up line in section 7 once the cause is fixed" \
    || die "cutover half undone; the apps are stopped. Run: sudo $0 --rollback $S"
}
trap rollback_now ERR
for k in "${KEYS[@]}"; do
  copy_into "${SCRATCH_VOL[$k]}" "${LIVE_VOL[$k]}"
  check_same "$work/$k.new" "${LIVE_VOL[$k]}" "live $k after replacing it"
  say "$k: replaced and checked"
done
trap - ERR

# ---- 6: start ----
start_live
say "done: live has the restored data; the old data is kept in ${BEFORE_VOL[pgdata]} and ${BEFORE_VOL[objects]}"
