# 2398 · A builder deletes their own account

Risk: RED (sign-in, personal data, firm membership). V2 only: it applies only on `jobguard_v2_local`.

Adds `identity.v2_delete_own_account(session digest, address)`, run only by `jobguard_identity`. It takes the person from
their live session. The address is the one the page showed: if it isn't that person's, nothing is deleted. In one transaction it:
- ends their firm membership and delegated grants. If they were the last owner, it ends every membership of the firm;
- ends every sign-in they have open;
- deletes their `identity.user_email` and `identity.challenge` rows, and replaces the address on their invitations
  with `deleted-<invitation id>@deleted.invalid`;
- writes one audit entry for the firm, and one append-only `control_plane.v2_account_deletion` row with ids only.

Locks are taken in the order signing in uses: the address, the firm (key 54), the session, the memberships, the audit
head. A second request waits, then finds its session ended and gets 28000. Every live membership is locked before it
decides who the last owner is, and the person's own membership must still be live then. Contractor revocations take the
same firm key.

It refuses, changing nothing:
- a sign-in more than 10 minutes old, by its `session.issued` row (`ACCOUNT_DELETE_SIGN_IN_AGAIN`);
- someone with more than one live firm, or whose firm requires or used single sign-on (`ACCOUNT_DELETE_NEEDS_HELP`).

New triggers on `app.membership` (`v2_closed_firm_guard`, `v2_closed_firm_revive_guard`): a closed firm never gets a new,
revived or moved membership (`FIRM_CLOSED`), and such a write must run at read committed, so the check after the wait
sees a closure that has just happened. Each new membership now takes the firm's key 54, as accepting an invitation
already does.

Changed rule: `identity.guard_invitation()` (0111) lets an invitation's address become that invitation's own tombstone
with every other column unchanged, and a tombstoned invitation can never be accepted. No login has UPDATE on the table, so only this routine can do it.

Undo: drop the two triggers and the function, and put back 0111's `guard_invitation`. Keep the log table: deletions can't
be undone.

Not deleted: job and accounting records, and the SHA-256 of an invited address
in `control_plane.v2_pilot_audit`, which is append-only. See `docs/operations/account-deletion.md`.
