#!/bin/bash
# Run ON BEN'S MAC by the Mac session, for the restore drill or a real recovery (runbook section 7 step 2).
# Asks Ben for the backup key in a hidden box and passes it over SSH stdin to `age` on the server, which decrypts
# the night's three files in /srv/restore to exactly these names (section 7 uses them as they are):
#   /srv/restore/db-<stamp>.dump   /srv/restore/objects-<stamp>.tar   /srv/restore/check-<stamp>.txt
# The key is never in argv, a file, a log, shell history or this script's output. It does pass through the
# server's memory while age runs (it is never saved there). The decrypted files are root's, mode 600 (review Q4
# B7.1): on the server only deploy/pilot/restore-verify.sh, run with sudo, reads them, for every check and load.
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
files=("db-$stamp.dump" "objects-$stamp.tar" "check-$stamp.txt")
# All three encrypted files must be there before Ben is asked for anything.
ssh -i "$sshkey" -o BatchMode=yes "$host" "for f in ${files[*]}; do sudo test -s /srv/restore/\$f.age || { echo \"missing /srv/restore/\$f.age\"; exit 1; }; done" \
  || { echo "fetch the night's three files first (runbook section 7 step 1); nothing decrypted"; exit 1; }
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
status=0
for f in "${files[@]}"; do
  printf '%s\n' "$key" | ssh -i "$sshkey" -o BatchMode=yes "$host" \
    "sudo sh -c 'umask 077 && age -d -i - -o /srv/restore/$f /srv/restore/$f.age' && sudo test -s /srv/restore/$f && sudo ls -l /srv/restore/$f" || status=1
done
unset key
[ "$status" = 0 ] || { echo "a file did not decrypt; do not go on with the restore"; exit 1; }
echo "decrypted /srv/restore/db-$stamp.dump, objects-$stamp.tar and check-$stamp.txt on the server"
