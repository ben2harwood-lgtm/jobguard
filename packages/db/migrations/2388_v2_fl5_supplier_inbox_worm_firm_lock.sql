-- FL-5 (migration 2388, RED firm): the firm lock for the last 30 job-bound tables: supplier matching, the bank feed, the
-- things-to-check inbox, practice runs, made-up charges and the evidence holds. The shared practice tenant holds several
-- firms, and these tables had only their tenant policy, so a runtime session bound to one firm could read another firm's
-- rows. Each takes the restrictive v2_practice_firm lock every V2 job table carries (2047, 2189, 2356, 2385): a row is
-- visible, and may be inserted, only when its job is visible through app.job's own firm policy. USING also checks new
-- rows, so there is no WITH CHECK.
-- No table, grant, routine, other policy or stored row changes. A no-op outside the V2 database. Safe to run twice.
BEGIN;

DO $v2$
DECLARE
  relation regclass;
BEGIN
  -- On a fresh database the shared runner reaches this file before the bootstrap has installed app.job's firm policy;
  -- the bootstrap runs it again after its closed list, and the firm-lock guard fails if a lock is missing.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  FOREACH relation IN ARRAY ARRAY[
    'app.inbox_decision_revision',
    'app.inbox_finding_revision',
    'app.inbox_metric_receipt',
    'app.inbox_outcome_event',
    'app.practice_exposure_schedule',
    'app.practice_feed_account',
    'app.practice_feed_command',
    'app.practice_feed_event',
    'app.practice_feed_job_owner',
    'app.practice_feed_receipt_match',
    'app.practice_supplier_credit_case_binding',
    'app.practice_supplier_credit_review_payment',
    'app.supplier_bill_supersession',
    'app.supplier_credit_consumption',
    'app.supplier_line_match_correction',
    'app.supplier_line_match_snapshot',
    'app.supplier_match_allocation',
    'app.supplier_match_proposal',
    'app.supplier_match_revision',
    'app.sandbox_run',
    'app.simulated_settlement_event',
    'app.synthetic_obligation',
    'app.synthetic_recovery_receipt',
    'app.worm_command',
    'app.worm_synthetic_version'
  ]::regclass[] LOOP
    EXECUTE format('DROP POLICY IF EXISTS v2_practice_firm ON %s', relation);
    EXECUTE format('CREATE POLICY v2_practice_firm ON %s AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id,j.id)=(%s.tenant_id,%s.job_id)))',
      relation, relation, relation);
  END LOOP;

  -- These five name no job: each joins every job-bound parent, locked too, on the parent's full key.
  -- northside_action_attribution belongs to an Enterprise practice run that 0167 refuses to record in this database, and
  -- a row names an upload or an evidence file, never both, so here runtime reads none of it. Enterprise is unchanged.
  DROP POLICY IF EXISTS v2_practice_firm ON app.sandbox_adapter_receipt;
  CREATE POLICY v2_practice_firm ON app.sandbox_adapter_receipt AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.sandbox_run p
        WHERE (p.tenant_id, p.id) = (sandbox_adapter_receipt.tenant_id, sandbox_adapter_receipt.run_id))
      AND EXISTS (SELECT FROM app.sandbox_work p
        WHERE (p.tenant_id, p.id) = (sandbox_adapter_receipt.tenant_id, sandbox_adapter_receipt.work_id)));

  DROP POLICY IF EXISTS v2_practice_firm ON app.sandbox_run_event;
  CREATE POLICY v2_practice_firm ON app.sandbox_run_event AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.sandbox_run p
        WHERE (p.tenant_id, p.id) = (sandbox_run_event.tenant_id, sandbox_run_event.run_id)));

  DROP POLICY IF EXISTS v2_practice_firm ON app.sandbox_work;
  CREATE POLICY v2_practice_firm ON app.sandbox_work AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.sandbox_run p
        WHERE (p.tenant_id, p.id) = (sandbox_work.tenant_id, sandbox_work.run_id)));

  DROP POLICY IF EXISTS v2_practice_firm ON app.worm_attempt;
  CREATE POLICY v2_practice_firm ON app.worm_attempt AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.worm_command p
        WHERE (p.tenant_id, p.id) = (worm_attempt.tenant_id, worm_attempt.command_id)));

  DROP POLICY IF EXISTS v2_practice_firm ON app.northside_action_attribution;
  CREATE POLICY v2_practice_firm ON app.northside_action_attribution AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.evidence_upload p
        WHERE (p.tenant_id, p.id) = (northside_action_attribution.tenant_id, northside_action_attribution.upload_id))
      AND EXISTS (SELECT FROM app.evidence_object p
        WHERE (p.tenant_id, p.id) = (northside_action_attribution.tenant_id, northside_action_attribution.evidence_id)));
END
$v2$;

COMMIT;
