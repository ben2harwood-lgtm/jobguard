#!/bin/bash
# Run ON BEN'S MAC by the Mac session. Makes the pilot backup key (age) so the
# private half is shown to Ben only on screen and never reaches this script's
# output, a log, the clipboard or any Claude transcript.
#   1. Makes the key pair in a private temp folder.
#   2. Opens the private key in TextEdit for Ben to copy into his password manager.
#   3. Asks Ben (hidden box) to paste it back from the password manager, to prove the saved copy is right.
#   4. Closes TextEdit's window and deletes the temp folder.
#   5. Prints ONLY the public key and saves it as BACKUP_AGE_RECIPIENT in secrets.txt.
# Needs: age (brew install age). Ben types nothing in a terminal.
set -euo pipefail
set +x
secrets="$HOME/Claude/Projects/jobguard-pilot/secrets.txt"
command -v age-keygen >/dev/null || { echo "age not installed (brew install age)"; exit 1; }
if grep -q '^BACKUP_AGE_RECIPIENT=age1' "$secrets" 2>/dev/null; then
  echo "secrets.txt already has BACKUP_AGE_RECIPIENT; refusing to make a second key"; exit 1; fi
umask 077
dir=$(mktemp -d "$HOME/Claude/Projects/jobguard-pilot/.keytmp.XXXXXX")
file="$dir/Complete Works pilot backup key.txt"
cleanup() {
  osascript -e 'tell application "TextEdit" to close (every document whose name is "Complete Works pilot backup key.txt") saving no' >/dev/null 2>&1 || true
  rm -rf "$dir"
}
trap cleanup EXIT
age-keygen -o "$dir/k" 2>/dev/null
pub=$(age-keygen -y "$dir/k")
priv=$(grep '^AGE-SECRET-KEY-' "$dir/k")
{ echo "Complete Works pilot backup key. Save the line below in your password manager"
  echo "as a new item called \"Complete Works pilot backup key\". This file is deleted afterwards."
  echo; echo "$priv"; } > "$file"
open -e "$file"
ok=0
for try in 1 2 3; do
  got=$(osascript <<'OSA' 2>/dev/null || true
text returned of (display dialog "Copy the key from the TextEdit window into your password manager. Then copy it back OUT of the password manager and paste it here, so we know the saved copy is right." default answer "" with hidden answer with title "Complete Works pilot backup key" buttons {"Cancel", "Check"} default button "Check")
OSA
)
  got=$(printf '%s' "$got" | tr -d '[:space:]')
  if [ "$got" = "$priv" ]; then ok=1; break; fi
  osascript -e 'display dialog "That did not match. Please check the saved item and try again." buttons {"OK"} with title "Complete Works pilot backup key"' >/dev/null 2>&1 || true
done
unset priv got
[ "$ok" = 1 ] || { echo "key NOT confirmed; nothing saved, temp key deleted"; exit 1; }
printf '\nBACKUP_AGE_RECIPIENT=%s\n' "$pub" >> "$secrets"
osascript -e 'display dialog "Saved. The key file has been deleted from this Mac. Only your password manager has it now." buttons {"OK"} with title "Complete Works pilot backup key"' >/dev/null 2>&1 || true
echo "backup key confirmed by Ben; public key (safe to share): $pub"
