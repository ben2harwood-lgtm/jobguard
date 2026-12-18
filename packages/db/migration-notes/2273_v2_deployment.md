# P1a / 2273 — deployment marker (RED)

Only jobguard_v2_local installs this table and the boolean helper. The name is
retained under the planner's 12 December 06:00 split; an immutable singleton
distinguishes rehearsal from pilot. No row means v2_is_pilot() returns false.
The marker is deployment control plane, not tenant business data: it holds no
firm/user content and cannot carry a tenant audit event before a tenant exists.
P1a introduces no tenant mutation command. Firm commands, audit/replay and
invitations are P1b, including reserved 2274/2275, and are excluded here.

The migration owns the table and fixed-search-path SECURITY DEFINER boolean.
RLS is enabled and forced, with SELECT for the migration owner only. Runtime,
identity and worker get no table privileges. Runtime, identity and session lookup
may execute the boolean. Only the bootstrap administrator inserts the marker;
UPDATE, DELETE and TRUNCATE are refused by a statement trigger, and the true-only
primary key refuses a second row. The administrator is still a trusted boundary:
an administrator able to disable triggers or drop objects can change deployment.

Pilot entry: with the existing dedicated local server initialized and dependencies
built, use JOBGUARD_ENV=pilot JOBGUARD_LOCAL_V2=1 JOBGUARD_V2_BACKEND=embedded
node tools/v2/pilot-bootstrap.mjs <verified-system-id> (or the existing docker
backend). All endpoint overrides remain subject to settings.mjs unchanged.
The CLI verifies the physical server before provisioning. It uses the existing
schema-only bootstrap, never 2001's seeded practice principal or seedV2. It
refuses any marker and any existing tenant, identity user, account, job or practice
company/session. A seeded rehearsal cannot be converted. This is schema setup,
not pilot launch or G1 approval; no app worker/provider/real data is enabled.

Proof: tools/v2/pilot.integration.test.mjs, imported by the full V2 seed suite,
covers a fresh real PostgreSQL install, empty firm/user/job/journal/audit counts,
duplicate bootstrap, seed refusal, owner and service-role refusals, catalog
grants/RLS, and upgrade from the predecessor objects. tools/v2-pilot.test.mjs
covers early mode refusal and the unchanged endpoint allowlist. CI execution is
required; authored proofs are not claimed as executed locally.

Recovery: stop before loading any data. If provisioning fails before the marker
insert, fix the migration/setup failure and retry; migrations track commits.
After the marker commits, a second bootstrap is deliberately refused. Never
delete/update the marker or relabel a rehearsal. Retain a snapshot for diagnosis,
then initialize a new isolated empty deployment under operator control. Forward
fix schema problems; do not reseed or reset an existing pilot. No data backfill.
