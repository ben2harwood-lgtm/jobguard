#!/bin/bash
# Run ON BEN'S MAC by the Mac session, for the restore drill (runbook section 7 step 2)
# or a real recovery. Asks Ben for the backup key in a hidden box and passes it over
# SSH stdin to `age` on the server. The key is never in argv, a file, a log, shell
# history or this script's output.
# Usage: restore-decrypt.sh <stamp>   (e.g. 20261231T0230Z; files already fetched to /srv/restore by rclone)
set -euo pipefail
set +x
stamp=${1:?stamp}
case "$stamp" in *[!0-9TZ]*) echo "bad stamp"; exit 1;; esac
proj="$HOME/Claude/Projects/jobguard-pilot"
# The server's SSH login (user@address) is kept only in the Mac's secrets.txt, never in the repo.
host=$(grep '^PILOT_SSH_HOST=' "$proj/secrets.txt" | tail -1 | cut -d= -f2)
[[ "$host" =~ ^[a-z_][a-z0-9_-]*@[A-Za-z0-9.:-]+$ ]] || { echo "no valid PILOT_SSH_HOST=user@address in secrets.txt"; exit 1; }
sshkey="$proj/id_ed25519_jobguard_pilot"
want=$(grep '^BACKUP_AGE_RECIPIENT=' "$proj/secrets.txt" | tail -1 | cut -d= -f2)
[ -n "$want" ] || { echo "no BACKUP_AGE_RECIPIENT in secrets.txt"; exit 1; }
key=""
for try in 1 2 3; do
  key=$(osascript <<'OSA' 2>/dev/null || true
text returned of (display dialog "Restore check: paste the \"Complete Works pilot backup key\" from your password manager." default answer "" with hidden answer with title "Complete Works restore" buttons {"Cancel", "Use key"} default button "Use key")
OSA
)
  key=$(printf '%s' "$key" | tr -d '[:space:]')
  if [ -n "$key" ] && [ "$(printf '%s\n' "$key" | age-keygen -y 2>/dev/null)" = "$want" ]; then break; fi
  key=""
  osascript -e 'display dialog "That is not the pilot backup key. Please check and try again." buttons {"OK"} with title "Complete Works restore"' >/dev/null 2>&1 || true
done
[ -n "$key" ] || { echo "key not given or wrong; nothing decrypted"; exit 1; }
for f in "db-$stamp.dump" "objects-$stamp.tar"; do
  printf '%s\n' "$key" | ssh -i "$sshkey" -o BatchMode=yes "$host" \
    "sudo age -d -i - -o /srv/restore/$f /srv/restore/$f.age && sudo ls -l /srv/restore/$f"
done
unset key
echo "decrypted db-$stamp.dump and objects-$stamp.tar on the server"
