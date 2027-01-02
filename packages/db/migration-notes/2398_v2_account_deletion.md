# 2398 · A builder deletes their own account

Risk: RED (sign-in, personal data, firm membership). V2 only: it applies only on `jobguard_v2_local`.

Adds `identity.v2_delete_own_account(session digest)`, run only by `jobguard_identity`. It takes the person from
their live session, never from the caller. In one transaction it:
- ends their firm membership and delegated grants. If they were the last owner, it ends every membership of the firm;
- ends every sign-in they have open;
- deletes their `identity.user_email` and `identity.challenge` rows, and replaces the address on their invitations
  with `deleted-<invitation id>@deleted.invalid`;
- writes one audit entry for the firm, and one append-only `control_plane.v2_account_deletion` row with ids only.

Locks are taken in the order signing in uses: the address, the firm (key 54), the session, the memberships, the audit
head. A second request waits, then finds its session ended and gets 28000.

It refuses, changing nothing, when the person is linked to more than one firm or came in through a company's single
sign-on (`ACCOUNT_DELETE_NEEDS_HELP`).

Changed rule: `identity.guard_invitation()` (0111) lets an invitation's address become that invitation's own tombstone
with every other column unchanged. No login has UPDATE on the table, so only this routine can do it.

Not deleted: job and accounting records, which keep the 8 December 2026 periods, and the SHA-256 of an invited address
in `control_plane.v2_pilot_audit`, which is append-only. See `docs/operations/account-deletion.md`.
