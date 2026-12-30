-- FL-4 (migration 2387, RED firm): the firm lock for the 35 money-back tables (recovery cases, claims, allocations, fees,
-- messages and follow-ups). The shared practice tenant holds several firms, and these job-bound tables had only their
-- tenant policy, so a runtime session bound to one firm could read another firm's rows. Each takes the restrictive
-- v2_practice_firm lock every V2 job table carries (2047, 2189, 2356, 2385): a row is visible, and may be inserted, only
-- when its job is visible through app.job's own firm policy. USING also checks new rows, so there is no WITH CHECK.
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
    'app.managed_recovery_election',
    'app.managed_recovery_pursuit',
    'app.recovery_allocation_command',
    'app.recovery_allocation_line_source',
    'app.recovery_allocation_review',
    'app.recovery_approval',
    'app.recovery_attribution_command',
    'app.recovery_attribution_reassessment',
    'app.recovery_attribution_revision',
    'app.recovery_case',
    'app.recovery_case_allocation',
    'app.recovery_case_allocation_reversal',
    'app.recovery_case_event',
    'app.recovery_case_terms_approval',
    'app.recovery_claim_line',
    'app.recovery_claim_revision',
    'app.recovery_demo_selection',
    'app.recovery_eligibility_revision',
    'app.recovery_eligibility_v3_review',
    'app.recovery_fee_derivation',
    'app.recovery_fee_journal',
    'app.recovery_follow_up',
    'app.recovery_follow_up_due',
    'app.recovery_follow_up_event',
    'app.recovery_follow_up_reminder',
    'app.recovery_message',
    'app.recovery_message_approval',
    'app.recovery_message_event',
    'app.recovery_message_sink',
    'app.recovery_payment_payer_mark',
    'app.recovery_review',
    'app.recovery_timeline_run'
  ]::regclass[] LOOP
    EXECUTE format('DROP POLICY IF EXISTS v2_practice_firm ON %s', relation);
    EXECUTE format('CREATE POLICY v2_practice_firm ON %s AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id,j.id)=(%s.tenant_id,%s.job_id)))',
      relation, relation, relation);
  END LOOP;

  -- These three name no job: each joins its own parent, locked above, on the parent's full key.
  DROP POLICY IF EXISTS v2_practice_firm ON app.recovery_follow_up_advance;
  CREATE POLICY v2_practice_firm ON app.recovery_follow_up_advance AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.recovery_follow_up p
        WHERE (p.tenant_id, p.id, p.run_id) = (recovery_follow_up_advance.tenant_id, recovery_follow_up_advance.follow_up_id, recovery_follow_up_advance.run_id)));

  DROP POLICY IF EXISTS v2_practice_firm ON app.recovery_follow_up_owner;
  CREATE POLICY v2_practice_firm ON app.recovery_follow_up_owner AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.recovery_follow_up p
        WHERE (p.tenant_id, p.id, p.run_id) = (recovery_follow_up_owner.tenant_id, recovery_follow_up_owner.follow_up_id, recovery_follow_up_owner.run_id)));

  DROP POLICY IF EXISTS v2_practice_firm ON app.recovery_timeline_signal;
  CREATE POLICY v2_practice_firm ON app.recovery_timeline_signal AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.recovery_timeline_run p
        WHERE (p.tenant_id, p.follow_up_id) = (recovery_timeline_signal.tenant_id, recovery_timeline_signal.follow_up_id)));
END
$v2$;

COMMIT;
