-- FL-3B (migration 2386, RED firm): the firm lock for the other 26 FL-3 tables: planning and readiness, property and
-- counterparty checks, commercial-integrity facts, discrepancies, goods receipts, landings, purchase orders, receipt
-- allocations, site visits and contractor work orders. The shared practice tenant holds several firms, and these
-- job-bound tables had only their tenant policy, so a runtime session bound to one firm could read another firm's rows.
-- Each takes the restrictive v2_practice_firm lock every V2 job table carries (2047, 2189, 2356, 2385): a row is
-- visible, and may be inserted, only when its job is visible through app.job's own firm policy. work_order_revision and
-- import_row_receipt hold no job_id; they follow their work order (and revision) instead, on each foreign key's full
-- key, except a refused import row, which names no revision (see below). USING also checks new rows, so there is no WITH CHECK. The lock applies to jobguard_runtime only, so definers,
-- workers and the operator's tools, which run as other roles, read exactly what they read before.
-- No table, grant, routine, other policy or stored row changes. A no-op outside the V2 database. Safe to run twice.
BEGIN;

DO $v2$
DECLARE
  relation regclass;
BEGIN
  -- On a fresh database the shared runner reaches this file before the bootstrap has installed app.job's firm policy;
  -- the bootstrap runs it again after its closed list, and the firm-lock guard fails if the lock is missing.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  FOREACH relation IN ARRAY ARRAY[
    'app.late_source_import',
    'app.planned_work_revision',
    'app.property_constraint_fact',
    'app.readiness_decision',
    'app.readiness_snapshot',
    'app.scheduled_readiness_plan',
    'app.scheduled_readiness_proposal',
    'app.site_visit',
    'app.commercial_integrity_activity_fact',
    'app.commercial_integrity_value_fact',
    'app.contractor_party_binding',
    'app.counterparty_check',
    'app.discrepancy_finding_revision',
    'app.discrepancy_review_outcome',
    'app.goods_receipt',
    'app.landing_allocation',
    'app.landing_reversal',
    'app.purchase_order_draft',
    'app.purchase_order_manual_attestation',
    'app.purchase_order_placement',
    'app.purchase_order_revision',
    'app.receipt_line_allocation',
    'app.work_order',
    'app.work_order_line'
  ]::regclass[] LOOP
    EXECUTE format('DROP POLICY IF EXISTS v2_practice_firm ON %s', relation);
    EXECUTE format('CREATE POLICY v2_practice_firm ON %s AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id,j.id)=(%s.tenant_id,%s.job_id)))',
      relation, relation, relation);
  END LOOP;

  -- A revision follows its work order, which the loop above has just locked.
  DROP POLICY IF EXISTS v2_practice_firm ON app.work_order_revision;
  CREATE POLICY v2_practice_firm ON app.work_order_revision AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.work_order w
      WHERE (w.tenant_id,w.id)=(work_order_revision.tenant_id,work_order_revision.work_order_id)));

  -- An import row's receipt follows its work order and its revision, each on its full key. A refused row names no
  -- revision (and often no work order): it is a contractor import's, and the repository shows it to tenant-wide importers
  -- and the member who recorded the batch. Outside the shared practice tenant the tenant policy still decides for it, as
  -- before; in the shared practice tenant, which holds no import batch (practice-catalog.json: practiceEmpty), it is no
  -- firm's and so hidden from every firm.
  DROP POLICY IF EXISTS v2_practice_firm ON app.import_row_receipt;
  CREATE POLICY v2_practice_firm ON app.import_row_receipt AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (CASE WHEN revision_id IS NULL THEN tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid
      ELSE EXISTS (SELECT FROM app.work_order w
          WHERE (w.tenant_id,w.id)=(import_row_receipt.tenant_id,import_row_receipt.work_order_id))
        AND EXISTS (SELECT FROM app.work_order_revision r
          WHERE (r.tenant_id,r.work_order_id,r.id)=(import_row_receipt.tenant_id,import_row_receipt.work_order_id,import_row_receipt.revision_id))
      END);
END
$v2$;

COMMIT;
