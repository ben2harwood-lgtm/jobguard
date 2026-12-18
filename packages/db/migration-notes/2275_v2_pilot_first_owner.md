# 2275 · Pilot first owner: operator invitation and redemption (P1b)

General signup stays closed in pilot. A firm's first owner arrives only through an operator invitation.

- `app.v2_pilot_invite_first_owner(firm name, email) → (firm_key, invitation_id)`. SECURITY DEFINER, owner and only
  grantee `jobguard_migration` (run by `tools/v2/pilot-operator.mjs`). Refuses unless the V2 database is marked pilot
  (`V2_PILOT_ONLY`). It creates the firm (a new identity tenant plus account, recorded in
  `control_plane.v2_pilot_firm`; `firm_key` is the tenant id) or reuses one of that name that has never had a member
  (`V2_PILOT_FIRM_HAS_MEMBERS` otherwise; 2001's practice tenants are `V2_PILOT_FICTIONAL_FIRM`). It writes one
  `owner`, `pilot_no_charge`, `pilot_operator` invitation with no issuer, single use, 72 hours, a delivery row and an
  audit row holding only the address's SHA-256.
- Only that function writes `issuer_kind = 'pilot_operator'` (trigger `v2_pilot_invitation_issuer`, which needs the
  function's transaction-local scope row, else `V2_PILOT_OPERATOR_ONLY` 42501), and no UPDATE changes an
  invitation's issuer_kind (`V2_PILOT_ISSUER_IMMUTABLE`).
- `control_plane.v2_pilot_owner_invite_delivery`: the invitation's delivery, kind `pilot_first_owner` only, bound
  to the invitation (there is no membership yet). `app.action_outbox` is untouched: it binds to a member's action
  authorisation and only takes `fake_*` adapters. P3's `pilot_owner_invite` email sends it; nothing is sent here.
- `identity.provision_verified_challenge` (0765's body, owner and grants kept; two lines added by exact anchor):
  - pilot refuses `signup` (no general signup);
  - a `pilot_operator` invitation goes to `identity.v2_pilot_redeem_first_owner`, after the existing challenge
    lock, tenant key 54, invitation lock (unused, unexpired, same verified address), request binding and SSO checks.
    It redeems only in pilot, only while the firm (row locked) has no locator and no redeemed owner. The owner
    membership's tenant and account come from the invitation. It records `control_plane.v2_pilot_first_owner` and a
    `v2.pilot.first_owner_redeemed` audit row. Anything else returns NULL with nothing written.
- `app.v2_pilot_linked_practice_allowed(identity_tenant, membership)`: P4's contract (2343 creates it closed if
  absent; 2343 runs later and never overwrites it). True in pilot for a membership a redeemed operator invitation made,
  while the user's locator for that firm still points at it. Activeness is re-checked by `linked_practice_authority`
  straight after P4's guard. How P4 reads the redemption: through this function only.
- `app.linked_practice_parent`: a session's environment must be `pilot_no_charge` in pilot and `synthetic_demo`
  otherwise (one exact anchor), so the redeemed owner's real session can enter linked practice for its firm.

Applied only in the V2 database; a no-op elsewhere. Safe to run twice (tables `IF NOT EXISTS`, the routine edits are
skipped once present). Refuses with `V2_PROVISION_BODY_CHANGED` or `V2_LINKED_PARENT_BODY_CHANGED` if an anchor is
not found exactly once.

Recovery: an invitation that went to the wrong address expires in 72 hours; while the firm has no member, the
operator can issue another for the same firm name (the earliest one redeemed wins). Rollback: forward-fix preferred.
To undo, re-run 0765's `provision_verified_challenge` and `linked_practice_parent` (then 2001's fence), and drop the
two functions and five tables.
