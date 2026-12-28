# 2346 · P1b's body for the pilot linked-practice contract

2343 (P4, decision B) creates `app.v2_pilot_linked_practice_allowed(identity_tenant, membership)`
answering false, and only if it does not exist yet. P1b owns the real body. It used to sit in
2275, which sorts before 2343, so two late migrations defined the same function and
`tools/v2/migration-order.mjs` refused to start. 2343 has already run on v2/main and is not edited.

2346 runs after 2343 and 2275 (`-- v2-after`) and replaces the closed body with the real answer.
It returns true in pilot for a membership made by a redeemed pilot-operator owner invitation
(`control_plane.v2_pilot_first_owner`, from 2275), while the firm's membership locator still points at it.
`linked_practice_authority` then re-checks that the membership is active.

Owner `jobguard_migration`; EXECUTE revoked from PUBLIC; no service role gets EXECUTE.
Rehearsal is unchanged. The body is the same text 2275 carried, so no behaviour changes
from the P1b head that was reviewed.
