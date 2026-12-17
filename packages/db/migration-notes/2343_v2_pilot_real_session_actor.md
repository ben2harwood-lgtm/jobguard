# 2343 · Pilot V2 commands name their actor from a real sign-in (P4)

P4 pilot feature mode. V2 commands find who is acting through `app.v2_work_plan_editor`
(2003) and `app.v2_walk_editor` (2217). Both only know linked practice credentials, and
2276 turns linked practice off in pilot, so on the pilot server no V2 command could name
an actor.

2343 adds `app.v2_pilot_bound_real_actor()` (owner `jobguard_binding_owner`, like 0765's
other binding readers; EXECUTE for `jobguard_migration` only). It answers the member of
this transaction's LP-6 binding only when the binding is a `real` identity session, is
live, and its tenant is both LP-11's policy tenant and the transaction's `app.tenant_id`.
Otherwise NULL. LP-6 checked the live session and its membership when it bound the request
(`lp6_session_authority('real', ...)`).

Both editors are re-installed: in pilot (`app.v2_is_pilot()`) they return that member and
ignore the digest the caller presents; otherwise they run 2003/2217's body unchanged.
Owner (`jobguard_migration`), SECURITY DEFINER, `search_path=pg_catalog` and runtime
EXECUTE are unchanged.

Applied only in the V2 database; a no-op elsewhere. Safe to run twice (CREATE OR REPLACE).

Rollback: forward-fix is preferred. To undo, re-run 2003's and 2217's editor definitions and
`DROP FUNCTION app.v2_pilot_bound_real_actor()`; rehearsal behaviour is the same either way.

Tests (`tools/v2/p4-pilot-actor.integration.test.mjs`, isolated cluster, run by the seed
suite): a real binding names its member in pilot whatever digest is presented; no binding,
practice / contractor / customer-delegated bindings, another tenant (bound or working),
no working tenant and an expired binding name nobody; with the marker flipped to rehearsal
inside a rolled-back transaction, a real binding names nobody; owners, grants and definer
settings; running 2343 twice leaves the catalog unchanged.
