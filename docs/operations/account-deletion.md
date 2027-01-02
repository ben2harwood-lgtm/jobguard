# Deleting an account

The page is `/delete-account`. It opens from More in the app, and the same web address goes on the Google Play and
App Store forms. Everyone proves their address with a new code first, even if they're signed in: the database refuses a
sign-in more than 10 minutes old, and refuses if the address on the page isn't the signed-in person's. Someone who can't get a code emails hello@completeworkshq.co.uk from the address on their account.

## What goes and what stays

| Straight away | Kept |
|---|---|
| The email address on the sign-in records, its codes and its invitations | Job records: deleted 90 days after the firm closes. If another owner is left, they stay with the firm |
| Every open sign-in, on every device | Invoices and payments: under the firm's accounting rules |
| The person's firm membership. If they were the last owner, everyone's, and the firm can never be joined again | Backups: every copy is deleted after 35 days |
| Certificate drafts on the device they used, if they were already signed in there | Which account (by id) was deleted, when, and which firm closed |

The 90 days and the 35 days are Ben's decisions of 2 January 2027.

## Still to settle before the apps go for review

1. Ben checks the page's wording with the privacy notice. A solicitor checks both once there is revenue.
2. **Nothing yet deletes a closed firm's job records after 90 days.** That clean-up must be live within 90 days of the
   first deletion. `control_plane.v2_account_deletion` holds the closed firm and the date it counts from.
3. A restored backup brings a deleted address back. `control_plane.v2_account_deletion` lists who to delete again, but
   deletions made after that backup have to come from the newer database or the off-site log. The crew erase log and
   its after-restore step are not on this branch; this table should join them when they land.
4. The pilot's own audit keeps a SHA-256 of each invited address. Tell the solicitor.
5. Links already sent to customers work until they run out, at most 30 days. The page says so.
6. The monthly backup copies must have the 35-day rule set on the backup store before this page goes live.
7. If an app store reviewer deletes the made-up firm's account, invite the reviewer again before the next review.

## Later, with an owner (the phone apps thread)

- Put this and the contractor requests in one lock order (they take the session, then the firm). Today PostgreSQL stops
  one of the two and nothing is half done.
- `identity.invite_member` takes no lock on the address, so an invitation written at the same moment can keep it until
  the invitation runs out.
- Any sign-in from the last 10 minutes is enough for the database. The page always asks for a new code, but a code made
  only for deleting would be stronger.
- More tests: a sign-in exactly 10 minutes old, an invitation or code check at the same moment as a deletion, a firm
  that requires single sign-on, and a second firm added while the deletion waits.
- Prove the migration on a database that already holds firms, not only on a new one.
