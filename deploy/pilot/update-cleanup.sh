# PH-3 (review Q8 A13.8): sourced by update.sh and recover.sh. end_updater <container name> removes the updater's
# container and ends every database session it left (its own connections, and pg_dump's and pg_restore's, are all
# named jobguard-pilot-update), then confirms both are gone. Every docker and database step has a time limit
# (UPDATER_CLEANUP_LIMIT seconds, 30 by default, then a hard kill 5 s later), so a stalled Docker daemon or database
# can't hold the exit for ever. Returns 0 only when it confirmed the container is gone and no session is left; it
# says out loud what it could not confirm.
updater_limit() { timeout -k 5 "${UPDATER_CLEANUP_LIMIT:-30}" "$@"; }
updater_sql() {
  updater_limit docker compose -f compose.yml --env-file .env exec -T postgres psql -U jobguard_v2_admin -d postgres -tAc "$1"
}
end_updater() {
  local name=$1 ok=0 left ended remaining=""
  updater_limit docker rm -f "$name" >/dev/null 2>&1 || true
  if ! left=$(updater_limit docker ps -a -q --filter "name=^${name}$" 2>/dev/null); then
    echo "WARNING: could not check that the updater container $name is gone (docker did not answer): check 'docker ps -a'" >&2; ok=1
  elif [[ -n "$left" ]]; then
    echo "WARNING: the updater container $name is still there: check 'docker ps -a'" >&2; ok=1
  fi
  # Only terminations that succeeded are counted (pg_terminate_backend returns false when it could not end one).
  if ! ended=$(updater_sql "SELECT count(*) FILTER (WHERE pg_terminate_backend(pid)) FROM pg_stat_activity
      WHERE application_name = 'jobguard-pilot-update' AND pid <> pg_backend_pid()" 2>/dev/null); then
    echo "WARNING: could not end database sessions the updater may have left (the database did not answer): check pg_stat_activity" >&2
    return 1
  fi
  ended=${ended//[[:space:]]/}
  [[ "$ended" == 0 ]] || echo "ended ${ended} database session(s) the updater left" >&2
  # A terminated session takes a moment to go: wait for none to be left, for at most the same limit.
  local deadline=$((SECONDS + ${UPDATER_CLEANUP_LIMIT:-30}))
  while (( SECONDS < deadline )); do
    remaining=$(updater_sql "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'jobguard-pilot-update' AND pid <> pg_backend_pid()" 2>/dev/null) || remaining=""
    remaining=${remaining//[[:space:]]/}
    [[ "$remaining" == 0 ]] && break
    sleep 1
  done
  if [[ "$remaining" != 0 ]]; then
    echo "WARNING: ${remaining:-an unknown number of} database session(s) named jobguard-pilot-update are still there: check pg_stat_activity" >&2
    return 1
  fi
  return "$ok"
}
