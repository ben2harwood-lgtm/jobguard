#!/bin/bash
# Run ON BEN'S MAC by the Mac session. Makes the pilot backup key (age). The private half is never written to a
# file and never reaches this script's output, a log or any Claude transcript.
#   1. Makes the key pair in this script's memory only (age-keygen to a variable, no key file).
#   2. Shows the private key in a dialog box for Ben to copy into his password manager. Copying uses the
#      clipboard: that is the one place it passes through besides the screen and the password manager.
#   3. Asks Ben (hidden box) to paste it back from the password manager, to check the saved copy is right. The
#      script can only check that the pasted value matches; it can't see where Ben copied it from.
#   4. Clears the clipboard (read back to check) and forgets the key, THEN says which happened.
#   5. Prints ONLY the public key and saves it as BACKUP_AGE_RECIPIENT in secrets.txt.
# Clipboard history tools, if Ben runs one, keep their own copy: clear it there too.
# Needs: age (brew install age). Ben types nothing in a terminal.
set -euo pipefail
set +x
secrets="$HOME/Claude/Projects/jobguard-pilot/secrets.txt"
command -v age-keygen >/dev/null || { echo "age not installed (brew install age)"; exit 1; }
if grep -q '^BACKUP_AGE_RECIPIENT=age1' "$secrets" 2>/dev/null; then
  echo "secrets.txt already has BACKUP_AGE_RECIPIENT; refusing to make a second key"; exit 1; fi
title="Complete Works pilot backup key"
# Review Q4 B7.8: the clipboard is cleared AND read back empty, or the script says it is not cleared.
clip_cleared=0
forget() {
  unset priv got PILOT_KEY 2>/dev/null || true
  clip_cleared=0
  if printf '' | pbcopy 2>/dev/null && [ -z "$(pbpaste 2>/dev/null | head -c 1)" ]; then clip_cleared=1; fi
}
trap forget EXIT
priv=$(age-keygen 2>/dev/null | grep '^AGE-SECRET-KEY-')
pub=$(printf '%s\n' "$priv" | age-keygen -y)
# The key reaches the dialog through this one process's environment (not its arguments, which other programs can list).
shown=$(PILOT_KEY="$priv" osascript <<'OSA' 2>/dev/null || true
set k to system attribute "PILOT_KEY"
button returned of (display dialog "Copy this key into your password manager as a new item called \"Complete Works pilot backup key\". It is not saved anywhere else." default answer k with title "Complete Works pilot backup key" buttons {"Cancel", "I saved it"} default button "I saved it")
OSA
)
[ "$shown" = "I saved it" ] || { forget; echo "cancelled; no key kept, nothing saved"; exit 1; }
ok=0
for try in 1 2 3; do
  got=$(osascript <<'OSA' 2>/dev/null || true
text returned of (display dialog "Now copy the key back OUT of your password manager and paste it here, so we know the saved copy is right." default answer "" with hidden answer with title "Complete Works pilot backup key" buttons {"Cancel", "Check"} default button "Check")
OSA
)
  got=$(printf '%s' "$got" | tr -d '[:space:]')
  if [ "$got" = "$priv" ]; then ok=1; break; fi
  osascript -e "display dialog \"That did not match. Please check the saved item and try again.\" buttons {\"OK\"} with title \"$title\"" >/dev/null 2>&1 || true
done
forget
[ "$ok" = 1 ] || { echo "key NOT confirmed; nothing saved, key forgotten"; exit 1; }
printf '\nBACKUP_AGE_RECIPIENT=%s\n' "$pub" >> "$secrets"
if [ "$clip_cleared" = 1 ]; then clip_words="the clipboard is now cleared"
else clip_words="the clipboard could NOT be cleared: copy any other text now to replace it"; fi
osascript -e "display dialog \"Checked. The key was never saved to a file on this Mac, and $clip_words. Keep it only in your password manager.\" buttons {\"OK\"} with title \"$title\"" >/dev/null 2>&1 || true
[ "$clip_cleared" = 1 ] || echo "WARNING: clipboard not cleared; Ben was told to copy other text over it"
echo "backup key confirmed by Ben; public key (safe to share): $pub"
