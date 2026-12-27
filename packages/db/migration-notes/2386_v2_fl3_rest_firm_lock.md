# 2386 · Firm lock for the rest of FL-3 (FL-3B, RED)

The practice tenant is shared by several firms, so tenant isolation alone does not keep
them apart. These 26 job-bound tables were waiting in the FL-3 pending list with no firm
policy: planning and readiness (`planned_work_revision`, `readiness_snapshot`,
`readiness_decision`, `scheduled_readiness_plan`, `scheduled_readiness_proposal`,
`late_source_import`), property and counterparty checks (`property_constraint_fact`,
`counterparty_check`), commercial integrity, discrepancies and landings
(`commercial_integrity_activity_fact`, `commercial_integrity_value_fact`,
`discrepancy_finding_revision`, `discrepancy_review_outcome`, `landing_allocation`,
`landing_reversal`, `receipt_line_allocation`), orders and goods receipts
(`purchase_order_draft`, `purchase_order_revision`, `purchase_order_manual_attestation`,
`purchase_order_placement`, `goods_receipt`) and site visits and contractor work orders
(`site_visit`, `contractor_party_binding`, `work_order`, `work_order_line`,
`work_order_revision`, `import_row_receipt`).

24 of them take the standard restrictive `v2_practice_firm` policy (2047, 2189, 2356,
2385): `FOR ALL TO jobguard_runtime`, with a join to `app.job` on `(tenant_id, job_id)`.
`job_id` is NOT NULL on all 24. `app.job`'s own firm rule (2001, 2106) then decides,
imported jobs included. `work_order_revision` has no `job_id` and follows its work order;
`import_row_receipt` follows its work order and its revision, each on the foreign key's
full key, as the guard requires, except a refused row (below). The `USING` expression also checks inserted rows.

Who reads these tables, and what changes for them:

- A runtime session bound to a firm now sees only that firm's rows, plus rows of jobs
  that are no firm's (no practice owner and not imported), which `app.job` shows everyone.
- A runtime session bound to no firm (a worker or tool using the runtime login) loses only
  rows whose job `app.job` already hides from it. The seed check compares the two row for
  row.
- Security definer routines run as their owner. The 57 definers that name one of these
  tables are owned by `jobguard_migration` or `jobguard_command_writer`, neither of which is
  inside `jobguard_runtime`, so the lock never reaches them. The seed check fails if a
  definer naming one of these tables is ever owned by a runtime role.
- The seed, restore and operator tools connect as the database owner or the migration
  role, and are not covered.
- A refused work order import row names no revision (and often no work order). Outside the
  shared practice tenant the tenant policy still decides for it, as before, so tenant-wide
  importers and the member who recorded the batch keep it, and the batch counts hold. In the
  shared practice tenant, which holds no import batch (`app.import_batch` is `practiceEmpty`),
  it is no firm's and is hidden from every firm. The firm-lock guard accepts this one extra
  form for an indirect table: `CASE WHEN (<nullable parent key> IS NULL) THEN (tenant_id <>
  <shared tenant>) ELSE <every job-bound parent joined on its full key> END`.

The tables leave `tools/v2/firm-lock/pending/FL-3.json`, so the firm-lock guard now fails
if any of them loses its lock. The three tables left there are 2385's.

Applied only in the V2 database, once `app.job` has its firm policy; a no-op elsewhere. On a
fresh database the shared runner passes it by and the bootstrap applies it after its closed
list. Safe to run twice. It changes no grant, routine, other policy or stored row.

Recovery: forward fix preferred. To undo, a later migration drops the 26 `v2_practice_firm`
policies and puts the tables back in the pending list. No data to restore.

Tests: `tools/v2/firm-lock/FL-3B.checks.mjs`, run by the V2 seed suite.
