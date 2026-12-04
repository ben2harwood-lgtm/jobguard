# 2106 · Q89 V2-FL-JOB: imported jobs belong to their importing firm (RED)

2001's `v2_practice_firm` policy on `app.job` let every job with no
`practice_session_digest` through. An imported job is stored exactly that way
(`provenance = 'imported'`, digest NULL), and every table locked "through a
visible job" (2001, 2025, 2047, 2068 and the photo lock) inherited the opening.
So a second linked firm sharing the practice tenant could read another firm's
imported job and its proposal, scope, quote and import rows.

2106 replaces only `app.job`'s own `v2_practice_firm` policy (still restrictive,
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

Proofs are the Q89 block in `tools/v2/seed.integration.test.mjs`. Before 2106 the
second firm read 24 rows across 13 tables for an imported job and an ownerless
one; with 2106 it reads none, on any direct or indirect locked table, and can't
update or delete the job. The owner still reads every row of its imported job and
its session job; the ownerless job is hidden from it too. Running 2106 twice
changes nothing.

## Two reads that skipped the job lock (desktop P1 on aee9200f)

- `app.imported_job_baseline` holds an imported job's description and accepted
  net value. It had tenant isolation only, so a second firm in the practice
  tenant could read it. 2106 gives it the standard `v2_practice_firm` lock
  (restrictive, `FOR ALL`, runtime only, a visible job). The table is taken out
  of FL-3's pending list; FL-3 must not lock it again.
- `app.capture_source` has no `job_id`: the proposal points at the source, so
  the FL catalog doesn't reach it. 2001 let every source but one seed id
  through. 2106 replaces that policy: a source a proposal claims is visible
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

## Rows that name a job, and claims made before 2106 (desktop P1s on 20f02a35)

Both practice firms share one backing tenant, so a tenant-isolated row that
names a job showed that job to the other firm. The import receipt policy above
only covered import keys.

- `app.v2_job_hidden(tenant, job text)` is SQL, STABLE, SECURITY DEFINER, owned
  by `jobguard_migration`, read-only, runtime-only EXECUTE. It applies
  app.job's own rule for the current firm, and is true only for a job that
  exists and that firm can't see. A job not created yet is not hidden, so a
  decision recorded before its job row still reads back.
- `v2_practice_job_receipt` (restrictive runtime `SELECT` on
  `app.command_receipt`): in the practice tenant, a receipt that names a hidden
  job anywhere in its semantic key or result is not readable, whatever the
  command (`app.v2_receipt_hidden(tenant, key, result)` checks every id in
  both). A diary entry's receipt holds the job id and the note text in its
  result; a finding evaluation's holds the job id in its key and the findings
  in its result (desktop P1 on cc545ade). An id that is a hidden job's quote
  document counts too (a quote send's key names the document). Existing
  receipts are covered.
- `v2_practice_job_decision` on `app.decision`, `app.decision_resolution` and
  `app.action_authorization`, through
  `app.v2_decision_subject_hidden(tenant, subject type, subject ref, decision)`
  (and `app.v2_decision_hidden(tenant, decision)` for the two child tables). A
  decision is hidden when its subject is a hidden job, a quote document of a
  hidden job (a quote send names the recipient, an acceptance the customer and
  amount; desktop P1 on cc545ade), or it is a finding's decision on a hidden
  job. An import's authorization holds the accepted net value. The decision
  policy takes the row's own fields, so it never reads `app.decision` itself.
- Still LATER (P2 on cc545ade): these definers answer true only for a job
  that exists, so a direct runtime call can tell a hidden job from an absent
  id. Marked LATER past the P2 round cap.
- `app.capture_source`: a source claimed by proposals on two firms' jobs,
  from before the one-firm trigger, now fails closed. While any claim sits on
  a job the current firm can't see
  (`app.v2_capture_source_hidden_claim`), the source is hidden from that firm
  too. No row is deleted, so the source stays for reconciliation.

Other tenants are unaffected: each policy passes any tenant other than the
practice tenant.

## The send, the dismissal, orders and recovery messages (desktop P1s on bb463056)

- `app.action_outbox` holds a quote send's recipient and rendered document and
  has its own read grant. It and `app.action_attempt` now follow their
  authorization (`app.v2_authorization_hidden`, `app.v2_outbox_hidden`).
- A finding dismissal's receipt names only the decision. `v2_receipt_hidden`
  now also counts an id that is a decision about a hidden job.
- A merchant order's approval names the purchase order revision, and a
  recovery message's approval the message. `v2_decision_subject_hidden` now
  resolves both to their job.

## The audit chain, folded from Q100 (desktop P1 on bb463056)

- `v2_practice_job_audit` (restrictive runtime `SELECT` on `app.audit_event`):
  in the practice tenant an event is hidden when its subject or any id in its
  payload is a hidden job, or a quote document, decision, authorization or
  outbox action of one (`app.v2_audit_hidden`). The v3 import's event names
  the imported job and its source. Appends are unchanged: `app.append_audit` is
  its own definer.
- The audit export verifies the whole chain, so it reads it through
  `app.v2_audit_chain(tenant)`: a checked definer (the bound tenant only,
  otherwise `42501`) that returns hidden events as stubs with their sequence,
  previous hash and event hash only. `verifyAuditChain` checks a stub's place
  and link, and every full event as before; the signed export accepts stubs.
  Other tenants' exports read `app.audit_event` directly, as before.

## The practice catalog, folded from Q98

`tools/v2/firm-lock/practice-catalog.json` classifies every relation runtime can
read that the job-bound firm-lock catalog doesn't reach: a runtime read rule
that names the bound firm (checked in the policy text), a security_invoker
view, no job data, or a contractor table with no practice rows (checked at the
end of the seed run). An unclassified relation fails the seed. It found
`app.customer_revision` (the customer's name and contact details) and
`app.site_revision` (the address) open tenant-wide. `v2_practice_party` now
decides per customer or site, across all its revisions, by the repository's
identityScope rule (`app.v2_party_hidden`): the party is the firm's when a job
it can see binds it (as customer or payer), or when the job.parties command
that created or revised it names such a job. Create, revise and bind are
separate commands, so an unbound party is normal (pre-review P1 on 582c31f6);
a party no visible job reaches is hidden, failing closed.

## Recovery follow-ups and unclaimed capture sources (desktop P1s on 7068b0f7)

- A decision about a recovery follow-up names `<follow-up>:<period>`. `v2_decision_subject_hidden` now reads the
  leading uuid of any subject reference, resolves `recovery_follow_up`, `recovery_case` and `customer_invoice`
  subjects to their job, and also hides a decision that any job table names in a `decision_id` column on a hidden job
  (for example `recovery_follow_up_due`). That table list is generated from the catalog when the migration runs, and
  each such table gets a `(tenant_id, decision_id)` index. Authorizations, outbox rows and attempts follow the decision.
- Receipts and audit events now share one checker (`v2_receipt_hidden` calls `v2_audit_hidden`), which also hides
  rows naming a recovery message or follow-up of a hidden job.
- In the practice tenant a capture source no proposal claims is nobody's: the capture command writes the source and
  its proposal in one transaction, so an unclaimed committed source is a legacy or seeded row and fails closed. Other
  tenants keep the mid-capture rule.
- Q89 covers a due follow-up's reminder approval (decision, due decision, authorization, outbox row, receipt: owner
  reads all five, the other firm none) and an unclaimed source (neither firm reads it).

## Practice customer links (pre-review P1 on cb445907)

- 2103's practice customer link writes a decision about its grant (`customer_portal`), an authorization and a fake
  email row naming the customer's address, and audit events naming only the grant. `v2_decision_subject_hidden`
  resolves a `customer_portal` subject through `customer_portal_grant`, and `v2_audit_hidden` reads a grant's or a
  customer session's job, so receipts and audit events follow. A Q99 knock-on test checks that the issuing firm reads
  every row and the other firm none.

## Saved audit exports (desktop P1 on cb445907)

- A saved export's file holds the full events its firm could read. `app.audit_export` gains `v2_firm_key`, filled by
  the insert with the bound firm, and a restrictive runtime policy makes a practice-tenant export its saving firm's
  only. An export with no firm (saved before 2106) is nobody's. The catalog moves the table from practiceEmpty to firm.

## Events that name a row of a job (desktop P1 on 9f03281f)

- A discrepancy review names its finding and a supplier supersession its fact revision, not the job. Each such
  command writes its job row with the event's id in `audit_event_id`. `app.v2_audit_rows_hidden(tenant, event)` hides
  an event when a row of any job table recorded with it is on a hidden job. The table list is generated from the
  catalog when the migration runs, each table gets a `(tenant_id, audit_event_id)` index, and both the audit policy and
  `v2_audit_chain` use it. Q89 plants both events and checks that the other firm reads neither and gets stubs in its chain.

## Audit events hidden by default (desktop P1s on 9f03281f and 868ec337, made structural)

- In the practice tenant an audit event is now hidden unless it resolves. `app.v2_audit_event_jobs` resolves an event
  to jobs through any id it names (a job, quote document, customer link grant or session), any job table's row recorded
  with it (`audit_event_id`), or, failing those, its subject id as a row of any job table (a supplier document for
  `supplier_facts.confirmed`). Both table lists come from the catalog when the migration runs.
  `app.v2_audit_event_hidden` shows an event only when its jobs are all visible, when it names a decision,
  authorization or outbox action (whose rules decide), or when its subject type is job-free (`audit-export`,
  `crew_contact`, `firm_profile`, `price_book_rate`, listed in practice-catalog.json's `auditJobFree`). The audit
  policy and `v2_audit_chain` use it; receipts keep `v2_audit_hidden`.
- The Q98 catalog test runs the live resolver over every practice event the seed wrote and fails on any event type
  that resolves to nothing and isn't job-free, so a new command can't add an event that skips the rule. It also checks
  that the job-free list in the policy matches the catalog. Q89 covers a supplier confirmation (the owner reads it, the
  other firm doesn't, and the other firm's chain stubs it).

## Default deny resolves to the caller's firm (pre-review P1s on 652ab1c0)

- One row resolver, `app.v2_row_jobs(tenant, id)`, finds the jobs an id belongs to: as a job, or as the id of a row of
  any job table (generated from the catalog). `app.v2_decision_jobs` resolves a decision through its subject
  reference's leading id and every job table's `decision_id`. `v2_decision_subject_hidden` is now default-deny: a
  practice decision that resolves to no job is nobody's, and its authorizations, outbox rows and attempts follow it.
- An audit event resolves to jobs (as before, with the subject going through `v2_row_jobs`), or to the decisions,
  authorizations and outbox actions it names (which must themselves resolve), or for the four firm-owned subjects to
  the owning firm (`app.v2_audit_event_firm`: a firm profile's key, a crew contact's or rate's `firm_key`, an export's
  `v2_firm_key`). There is no job-free pass any more; anything unresolved is hidden from every firm.
- practice-catalog.json's `auditSubjects` classes every subject type the code writes (scanned from the db package and
  the API). The Q98 test checks that scan, the firm-owned list against the policy, that no contractor-only subject
  appears in the practice tenant, that every practice event the seed writes resolves (with two negative controls), and
  that neither practice firm reads the other's firm-owned events.
