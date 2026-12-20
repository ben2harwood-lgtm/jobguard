# 2343 · Pilot linked practice opens only for an admitted membership (P4, decision B)

Every screen and V2 command runs on linked practice: a real identity sign-in linked to a
practice credential (0741). 2276 turned linked practice off in pilot entirely, so on the
pilot server nobody could use the app. P4 decision B (17 Dec): pilot firms live in the V2
practice model they were built and firm-isolation-tested for.

2343 swaps 2276's guard line in `app.lp6_session_authority` (credential branch) for:
`IF app.v2_is_pilot() AND NOT app.v2_pilot_linked_credential_allowed(p_credential) THEN RETURN; END IF;`
The rest of the definition, its owner (`jobguard_session_lookup`) and grants are kept.

- `app.v2_pilot_linked_credential_allowed(credential)`: reads the credential's own real
  membership from 0741's `identity_practice_credential` row (never from the request) and asks
  the contract below. EXECUTE for `jobguard_session_lookup` only.
- `app.v2_pilot_linked_practice_allowed(identity_tenant, membership)`: THE CONTRACT. 2343
  creates it answering false, and only if it does not exist yet. P1b's first-owner redemption
  (2275) owns its real body: a membership made by a redeemed pilot-operator owner invitation,
  still active. No EXECUTE for any service role.

Until P1b lands, pilot stays exactly as closed as 2276 left it. Rehearsal never reaches the
guard (it needs `app.v2_is_pilot()`).

Applied only in the V2 database; a no-op elsewhere. Safe to run twice (the swap is skipped
once done; the contract is never overwritten). Every V2 bootstrap pass re-runs 2276 and then 2343 (P1c's schema
step runs the late V2 migrations after the package pass); 2276 then puts its closed guard back above the
narrowed one, and 2343 takes that line out again, so the narrowed guard stays exactly once (fixed in P1c #1557). Refuses with `V2_LINKED_PRACTICE_GUARD_CHANGED`
if 2276's guard is not found exactly once.

Rollback: forward-fix preferred. To undo, re-run 0765's `lp6_session_authority` and then 2276.

Tests (`tools/v2/p4-pilot-linked-practice.integration.test.mjs`, isolated cluster, run by the
seed suite): the guard is swapped once and the owner kept; with the contract closed a linked
credential gets nothing in pilot; with it open for that membership the credential passes the
guard (and another credential does not); rehearsal never reaches the guard; grants; running
2343 twice changes nothing and never closes a contract P1b already opened. P1a's own tests
(`pilot.integration`, `v2-pilot`) still pass.
