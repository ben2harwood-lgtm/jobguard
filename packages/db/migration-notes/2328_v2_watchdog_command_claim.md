# 2328 · V2 watchdog command claim seen across practice firms (H1 PR-08, RED firm)

Pre-pilot hardening item PR-08. 0096's `app.reserve_watchdog_command_id()` is a
SECURITY INVOKER insert trigger on every watchdog store: it refuses a row under a
command id that is already claimed (in `app.watchdog_command_identity`) for another
kind or job, or by an earlier transaction. 2137 gave the claim table the restrictive
`v2_practice_firm` policy, so a runtime session of one practice firm can't see another
firm's claim. The trigger then read "not claimed", and a firm could store a row under
a command id another firm had already used.

2328 adds `app.v2_watchdog_command_claim(tenant, command id, kinds, job)`, a SECURITY
DEFINER helper owned by `jobguard_migration`. It reads the claim under
`tenant_isolation` only (bound to the request's tenant) and answers a verdict:
`free`, `conflict`, `own` (claimed in this transaction) or `earlier`. It never returns
another firm's job id or command type. Only `jobguard_runtime` may execute it (the
only role 0096 lets read the claim table). The trigger is re-installed with 0096's
rules unchanged, asking the helper instead of reading the table.

`claimCommandIdentity` was already safe (its insert conflicts on the primary key, and
its hidden read then answers IDEMPOTENCY_CONFLICT).

Applied only in the V2 database once 2137's practice-firm policy on `app.job` exists;
a no-op elsewhere. Safe to run twice (CREATE OR REPLACE, same owner and grants).

Limit: a runtime session can ask the helper whether a guessed command id is claimed
for a guessed job. Command ids and job ids are random UUIDs, and the claim path
already answers a conflict for a claimed id, so this tells nothing new.

Rollback: forward-fix is preferred. To undo, re-run 0096's
`app.reserve_watchdog_command_id()` body as `CREATE OR REPLACE` (V2 database only)
and drop the helper; the cross-firm gap then returns.

Tests (`tools/v2/seed.integration.test.mjs`, "H1 PR-08"): a probe store with 0096's
trigger; firm A completes a proof; firm B can't see the claim, yet its row under that
id (on its own job or firm A's) is refused with IDEMPOTENCY_CONFLICT; firm A's own
later row is still refused, and a fresh id is stored. Upgrade: over 0096's trigger the
other firm's row goes in; 2328 refuses it again, and a second run changes nothing.
