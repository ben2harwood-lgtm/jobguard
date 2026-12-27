-- FL-5 (migration 2388, RED firm): the firm lock for the last 30 job-bound tables: supplier matching, the bank feed, the
-- things-to-check inbox, practice runs, made-up charges and the evidence holds. The shared practice tenant holds several
-- firms, and these tables had only their tenant policy, so a runtime session bound to one firm could read another firm's
-- rows. Each takes the restrictive v2_practice_firm lock every V2 job table carries (2047, 2189, 2356, 2385): a row is
-- visible, and may be inserted, only when its job is visible through app.job's own firm policy. USING also checks new
-- rows, so there is no WITH CHECK.
-- A watchdog command id belongs to one job for the whole practice tenant, and these stores hold some of those ids. So
-- that hiding another firm's row doesn't free its id, app.v2_watchdog_command_elsewhere answers yes or no, as 2328 does.
-- No table, grant on a table, other policy or stored row changes. A no-op outside the V2 database. Safe to run twice.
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

  -- Whether a store row on another job already took this command id. watchdog.ts reads the stores as runtime, so a firm
  -- lock hides another firm's row from it; this reads them as the owner, in the bound tenant only, and names nothing.
  -- It answers only about a job of the caller's own firm (app.job's own rule, 2229): any other job id gets false, as an id
  -- nobody holds does, so it can't say which job holds a command. claimCommandIdentity can't claim for such a job anyway.
  -- stage_completion is left out: its owner can't read it, and proof.complete always claims its id first.
  CREATE OR REPLACE FUNCTION app.v2_watchdog_command_elsewhere(cid uuid, jid uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
    SELECT EXISTS (
      SELECT FROM app.job j WHERE j.tenant_id = (SELECT app.lp11_policy_tenant()) AND j.id = jid AND CASE
        WHEN j.practice_session_digest IS NOT NULL THEN app.current_firm_profile_key() = 'practice:' || j.practice_session_digest
        WHEN j.provenance = 'imported' AND j.tenant_id = '11111111-1111-4111-8111-111111111111'::uuid THEN app.v2_firm_owns_imported_job(j.tenant_id, j.id)
        ELSE true END
    ) AND EXISTS (
      SELECT FROM (SELECT app.lp11_policy_tenant() AS id) t CROSS JOIN LATERAL (
        SELECT job_id FROM app.planned_work_revision WHERE tenant_id = t.id AND command_id = cid
        UNION ALL SELECT job_id FROM app.readiness_decision WHERE tenant_id = t.id AND command_id = cid
        UNION ALL SELECT job_id FROM app.discrepancy_finding_revision WHERE tenant_id = t.id AND command_id = cid
        UNION ALL SELECT job_id FROM app.discrepancy_review_outcome WHERE tenant_id = t.id AND command_id = cid
        UNION ALL SELECT job_id FROM app.supplier_bill_supersession WHERE tenant_id = t.id AND command_id = cid
        UNION ALL SELECT job_id FROM app.supplier_match_revision WHERE tenant_id = t.id AND command_id = cid
        UNION ALL SELECT job_id FROM app.supplier_fact_revision WHERE tenant_id = t.id AND command_id = cid
        UNION ALL SELECT job_id FROM app.inbox_outcome_event WHERE tenant_id = t.id AND command_id = cid AND event_kind = 'dismissed'
        UNION ALL SELECT nullif(split_part(semantic_key, ':', 2), '')::uuid FROM app.command_receipt
          WHERE tenant_id = t.id AND command_id = cid AND command_type = 'inbox.seed'
        UNION ALL SELECT job_id FROM app.purchase_order_placement WHERE tenant_id = t.id AND command_id = cid
        UNION ALL SELECT job_id FROM app.evidence_upload WHERE tenant_id = t.id AND id = cid
        UNION ALL SELECT job_id FROM app.job_work_state_event WHERE tenant_id = t.id AND command_id = cid AND source_receipt_id IS NULL
        UNION ALL SELECT predecessor_job_id FROM app.job_link WHERE tenant_id = t.id AND command_id = cid
        UNION ALL SELECT job_id FROM app.job_diary_entry WHERE tenant_id = t.id AND command_id = cid
        UNION ALL SELECT job_id FROM app.customer_message_source WHERE tenant_id = t.id AND command_id = cid
      ) held WHERE held.job_id <> jid)
  $f$;
  REVOKE ALL ON FUNCTION app.v2_watchdog_command_elsewhere(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_watchdog_command_elsewhere(uuid, uuid) TO jobguard_runtime;
END
$v2$;

COMMIT;
