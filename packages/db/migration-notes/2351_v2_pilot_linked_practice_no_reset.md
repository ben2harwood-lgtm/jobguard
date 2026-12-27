# 2351 · The pilot never resets a firm's linked practice (CW-46 reset)

Linked practice (0741) gives each sign-in its own credential, and every credential of a firm points
to that firm's one owner digest (`control_plane.identity_practice_company`). Pilot jobs are stamped
with that owner digest, which is why a firm keeps its jobs across sign-ins and devices.

The "reset" action of `identity.enter_linked_practice` mints a new owner digest and revokes the old
one. In the pilot that would orphan every job a real firm has. 2351 adds one guard line at the top of
the routine:

`IF app.v2_is_pilot() AND command->>'action'='reset' THEN RAISE EXCEPTION 'PRACTICE_RESET_UNAVAILABLE' USING ERRCODE='42501'; END IF;`

It fires before anything is read or written. "enter" is unchanged. The rest of the definition, its
owner (`jobguard_migration`) and grants (`jobguard_identity`) are kept. `enterLinkedPracticeCompany`
refuses reset in the pilot before calling SQL, and `/api/auth/practice` answers 409
`PRACTICE_RESET_UNAVAILABLE` with a plain message.

Rehearsal: unchanged (the guard needs `app.v2_is_pilot()`). Applied only in the V2 database; a no-op
elsewhere. Safe to run twice (skipped once the guard is there). Refuses with
`V2_LINKED_PRACTICE_ENTRY_CHANGED` if 0741's opening lines are not found exactly once.

Rollback: forward-fix preferred. To undo, re-run 0741's `identity.enter_linked_practice` body.

Tests: `tools/v2/cw46-reset.integration.test.mjs` (isolated cluster, real pilot first owner, run by
the seed suite).
