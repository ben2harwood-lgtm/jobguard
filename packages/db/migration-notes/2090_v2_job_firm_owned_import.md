# 2090 · Q89 V2-FL-JOB: imported jobs belong to their importing firm (RED)

2001's `v2_practice_firm` policy on `app.job` let every job with no
`practice_session_digest` through. An imported job is stored exactly that way
(`provenance = 'imported'`, digest NULL), and every table locked "through a
visible job" (2001, 2025, 2047, 2068 and the photo lock) inherited the opening.
So a second linked firm sharing the practice tenant could read another firm's
imported job and its proposal, scope, quote and import rows.

2090 replaces only `app.job`'s own `v2_practice_firm` policy (still restrictive,
`FOR ALL`, `jobguard_runtime` only, USING equal to WITH CHECK):

- a job with a digest is its digest's firm's, as in 2001;
- an imported job in the shared practice tenant is visible to, and writable by,
  only the firm that owns it, decided by the owned-job walk 0734 and
  `practiceOwnedJobsSql` use (the firm's own jobs, then jobs imported from them
  through `job_import_v3`, or v1's frozen parties plus a succeeded adopt
  receipt);
- an imported job no firm owns is visible to no practice firm;
- anything else keeps 2001's pass-through.

The walk is `app.v2_firm_owns_imported_job(tenant, job)`: plpgsql, STABLE,
SECURITY DEFINER owned by `jobguard_migration`, `search_path = pg_catalog,
pg_temp`, read-only, boolean result. As definer it reads `app.job` without the
runtime policy, so there is no recursion; `tenant_isolation` still applies.
Only `jobguard_runtime` may execute it. Main's import definer is not subject to
this policy, so imports still write. Main's policies, lp6, 0734 and every
indirect lock are unchanged.

The V2 bootstrap applies this last, after 2047, only in `jobguard_v2_local` with
2001's policy present; elsewhere it is a no-op, which the empty proof records.
The FL guard's root rule is updated to this policy.

Proofs are the Q89 block in `tools/v2/seed.integration.test.mjs`. Before 2090 the
second firm read 24 rows across 13 tables for an imported job and an ownerless
one; with 2090 it reads none, on any direct or indirect locked table, and can't
update or delete the job. The owner still reads every row of its imported job and
its session job; the ownerless job is hidden from it too. Running 2090 twice
changes nothing.

## Two reads that skipped the job lock (desktop P1 on aee9200f)

- `app.imported_job_baseline` holds an imported job's description and accepted
  net value. It had tenant isolation only, so a second firm in the practice
  tenant could read it. 2090 gives it the standard `v2_practice_firm` lock
  (restrictive, `FOR ALL`, runtime only, a visible job). The table is taken out
  of FL-3's pending list; FL-3 must not lock it again.
- `app.capture_source` has no `job_id`: the proposal points at the source, so
  the FL catalog doesn't reach it. 2001 let every source but one seed id
  through. 2090 replaces that policy: a source a proposal claims is visible
  only through a visible proposal (and so a visible job). The claim check
  `app.v2_capture_source_claimed(tenant, source)` is SQL, STABLE, SECURITY
  DEFINER owned by `jobguard_migration`, read-only, runtime-only EXECUTE. A
  source no proposal claims yet (mid-capture) stays readable by its tenant, as
  before.

## One firm per capture source, and import receipts (desktop P1s on db6a7cf6)

- A second firm could insert its own proposal pointing at a source another
  firm's proposal already claims, and the source policy would then let both
  firms read it. `app.v2_capture_source_one_firm()` (SECURITY DEFINER trigger
  function, `BEFORE INSERT` on `app.job_record_proposal`, not callable by
  runtime) refuses with `42501 V2_CAPTURE_SOURCE_CLAIMED` when a proposal on a
  job the current firm can't see (app.job's own rule, evaluated for the current
  firm) already names the source. It takes a per-source advisory lock, so two
  firms can't race. An import, run by the owning firm, still copies its
  proposals; other tenants are unaffected.
- `app.command_receipt` is tenant-isolated only. An import receipt
  (`import:<job>` for v1, `import-v3:<command>` for v3) carries the imported
  job's id and money. The restrictive runtime `SELECT` policy
  `v2_practice_import_receipt` lets runtime read one in the practice tenant
  only when the job it names is visible, so only the owning firm reads it and
  replays from it. A v3 receipt still in progress holds no result and stays
  readable to its tenant. Every other receipt is unchanged.

## Rows that name a job, and claims made before 2090 (desktop P1s on 20f02a35)

Both practice firms share one backing tenant, so a tenant-isolated row that
names a job showed that job to the other firm. The import receipt policy above
only covered import keys.

- `app.v2_job_hidden(tenant, job text)` is SQL, STABLE, SECURITY DEFINER, owned
  by `jobguard_migration`, read-only, runtime-only EXECUTE. It applies
  app.job's own rule for the current firm, and is true only for a job that
  exists and that firm can't see. A job not created yet is not hidden, so a
  decision recorded before its job row still reads back.
- `v2_practice_job_receipt` (restrictive runtime `SELECT` on
  `app.command_receipt`): in the practice tenant, a receipt whose
  `result.jobId` names a hidden job is not readable, whatever the command. A
  diary entry's receipt holds the job id and the note text.
- `v2_practice_job_decision` on `app.decision` (`subject_type = 'job'`), and on
  `app.decision_resolution` and `app.action_authorization` through
  `app.v2_decision_hidden(tenant, decision)`. An import's authorization holds
  the accepted net value.
- `app.capture_source`: a source claimed by proposals on two firms' jobs,
  from before the one-firm trigger, now fails closed. While any claim sits on
  a job the current firm can't see
  (`app.v2_capture_source_hidden_claim`), the source is hidden from that firm
  too. No row is deleted, so the source stays for reconciliation.

Other tenants are unaffected: each policy passes any tenant other than the
practice tenant.
