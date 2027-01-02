# Deleting an account

The page is `/delete-account`. It opens from More in the app, and the same web address goes on the Google Play and
App Store forms. Someone who isn't signed in proves their address with a code first. Someone who can't get a code
emails hello@completeworkshq.co.uk from the address on their account.

## What goes and what stays

| Straight away | Kept |
|---|---|
| The email address on the sign-in records, its codes and its invitations | Job records: 6 years after the job ends, 12 for a deed |
| Every open sign-in, on every device | Invoices and payments: under the firm's accounting rules |
| The person's firm membership. If they were the last owner, everyone's | Backups: nightly copies 35 days, monthly copies 400 days (`deploy/pilot/backup.sh`) |
| Drafts saved on the device they used | Which account (by id) was deleted, when, and which firm closed |

The keep periods are Ben's decision of 8 December 2026 (`v2-data-keeping.md`).

## Still to settle before the apps go for review

1. Ben and the solicitor check the page's wording with the privacy notice.
2. Nothing yet deletes a closed firm's records when the keep period ends. This is the gap already listed in
   `v2-data-keeping.md`.
3. A restored backup brings a deleted address back. `control_plane.v2_account_deletion` lists who to delete again, but
   deletions made after that backup have to come from the newer database or the off-site log. The crew erase log and
   its after-restore step are not on this branch; this table should join them when they land.
4. The pilot's own audit keeps a SHA-256 of each invited address. Tell the solicitor.
5. Links already sent to customers work until they run out, at most 30 days. The page says so.
6. `v2-data-keeping.md` says every backup goes after 35 days, but monthly copies are set to 400. The page uses the real
   figures. BACKUP-WORDS settles which one changes, and this page must follow it.
7. If an app store reviewer deletes the made-up firm's account, invite the reviewer again before the next review.
