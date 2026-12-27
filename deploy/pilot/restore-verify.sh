#!/usr/bin/env bash
# PH-6 (review B7, Q4): runbook section 7 steps 4, 6 and 7 on the SCRATCH project jobguard-restore only.
# Run on the server from /srv/jobguard, as root (the decrypted files in /srv/restore are root's, mode 600, and this
# script is the one reader of them for the check, the load and the comparison, review Q4 B7.1):
#   sudo deploy/pilot/restore-verify.sh inputs <stamp>   step 4: both inputs read back whole
#   sudo deploy/pilot/restore-verify.sh load <stamp>     step 6: scratch database and object files from the backup
#   sudo deploy/pilot/restore-verify.sh check <stamp>    step 7: the scratch copy is the backup, whole
# It never names the live project. Every command's exit status counts, and every docker step has a time limit
# (RESTORE_STEP_TIMEOUT seconds, default 1800).
set -Eeuo pipefail
umask 077

SCRATCH=jobguard-restore
ENV_FILE=deploy/pilot/.env
COMPOSE_FILE=deploy/pilot/compose.yml
DIR=/srv/restore
STEP_TIMEOUT=${RESTORE_STEP_TIMEOUT:-1800}

die() { echo "restore-verify: $*" >&2; exit 1; }
what=${1:-}; S=${2:-}
[[ "$S" =~ ^[0-9]{8}T[0-9]{4}Z$ ]] || die "usage: $0 inputs|load|check <stamp like 20261231T0230Z>"
[ "$(id -u)" = 0 ] || die "run with sudo (the decrypted files are root's)"
[ -f "$COMPOSE_FILE" ] && [ -f "$ENV_FILE" ] || die "run from /srv/jobguard (needs $COMPOSE_FILE and $ENV_FILE)"
DUMP="$DIR/db-$S.dump"; TAR="$DIR/objects-$S.tar"; LIST="$DIR/check-$S.txt"
for f in "$DUMP" "$TAR" "$LIST"; do [ -s "$f" ] || die "missing or empty $f (step 2 decrypts it)"; done

r() { timeout "$STEP_TIMEOUT" docker compose -p "$SCRATCH" -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }
# `run --rm` containers get a name so a timeout can remove them.
n=0
rrun() {
  n=$((n + 1)); local name="jobguard-restore-verify-$$-$n" rc=0
  r run --rm --no-deps -T --name "$name" "$@" || rc=$?
  if [ "$rc" -ne 0 ]; then docker rm -f "$name" >/dev/null 2>&1 || true; fi
  return "$rc"
}
psql_admin() { r exec -T postgres psql -X -q -A -t -v ON_ERROR_STOP=1 -U jobguard_v2_admin -d jobguard_v2_local "$@"; }
only_postgres() {
  [ "$(r ps --all --format '{{.Service}}')" = postgres ] \
    || die "the scratch project must have only its postgres container now (step 3); found: $(r ps --all --format '{{.Service}}' | tr '\n' ' ')"
}

case "$what" in
inputs)
  only_postgres
  r exec -T postgres pg_restore --list < "$DUMP" > /dev/null || die "the dump does not read back whole"
  tar -tf "$TAR" > /dev/null || die "the objects archive does not read back whole"
  tail -1 "$LIST" | grep -Eq '^objects-total [1-9][0-9]*$' || die "the check list is cut short (no objects-total line)"
  grep -Eq '^tables-total [1-9][0-9]*$' "$LIST" || die "the check list is cut short (no tables-total line)"
  echo "restore-verify: inputs ok ($(grep -c '^table ' "$LIST") tables, $(grep -c '^object ' "$LIST") object files listed)"
  ;;
load)
  only_postgres
  r exec -T postgres sh -c 'dropdb -U jobguard_v2_admin jobguard_v2_local && pg_restore --create --exit-on-error -U jobguard_v2_admin -d postgres' \
    < "$DUMP" || die "database restore failed"
  # As root, keeping each file's owner from the backup: MinIO's files are uid 1001 and the volume root is root's;
  # run as MinIO's own user, tar stops with an error on ".".
  rrun --user 0 --entrypoint tar objects -C /bitnami/minio/data --numeric-owner -xpf - < "$TAR" || die "object files restore failed"
  echo "restore-verify: loaded"
  ;;
check)
  # Before MinIO starts: it rewrites its own metadata when it runs.
  [ -z "$(r ps -q objects)" ] || die "the scratch object store is running; this check must run before it starts"
  got=$(mktemp -d); trap 'rm -rf "$got"' EXIT
  psql_admin < deploy/pilot/restore-check.sql > "$got/db" || die "the database check query failed"
  rrun --entrypoint sh objects -s < deploy/pilot/objects-list.sh > "$got/objects" || die "the object listing failed"
  tail -1 "$got/db" | grep -Eq '^tables-total [1-9][0-9]*$' || die "the database check list is incomplete"
  tail -1 "$got/objects" | grep -Eq '^objects-total [1-9][0-9]*$' || die "the object listing is incomplete"
  # Review Q4 B7.11c: zero foreign keys that are not VALID, on its own, not only "the same as at backup time".
  bad=$(psql_admin -c "SELECT count(*) FROM pg_constraint WHERE contype = 'f' AND NOT convalidated") || die "foreign key query failed"
  [ "$bad" = 0 ] || die "$bad foreign key(s) are not VALID on the restored copy: $(psql_admin -c "SELECT string_agg(conrelid::regclass || ' ' || conname, ', ') FROM pg_constraint WHERE contype = 'f' AND NOT convalidated")"
  if ! cat "$got/db" "$got/objects" | cmp -s "$LIST" -; then
    echo "restore-verify: the restored copy is NOT the backup:" >&2
    cat "$got/db" "$got/objects" | diff "$LIST" - | head -40 >&2 || true
    exit 1
  fi
  echo "restore-verify: the copy is the backup ($(grep -c '^table ' "$LIST") tables, $(grep -c '^object ' "$LIST") object files, every foreign key VALID)"
  ;;
*) die "usage: $0 inputs|load|check <stamp>" ;;
esac
