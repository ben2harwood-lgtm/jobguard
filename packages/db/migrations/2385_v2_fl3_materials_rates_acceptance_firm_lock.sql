-- FL-3A (migration 2385, RED firm): the firm lock for three FL-3 tables a pilot firm's own commands write or read:
-- material_requirement, rate_book_observation and activation_acceptance_operation_use. The shared practice tenant holds
-- several firms, and these job-bound tables had only their tenant policy, so a runtime session bound to one firm could
-- read another firm's rows. Each takes the restrictive v2_practice_firm lock every V2 job table carries (2047, 2189,
-- 2356): a row is visible, and may be inserted, only when its job is visible through app.job's own firm policy. USING
-- also checks new rows, so there is no WITH CHECK. No table, grant, routine, other policy or stored row changes.
-- A no-op outside the V2 database. Safe to run twice.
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
    'app.material_requirement',
    'app.rate_book_observation',
    'app.activation_acceptance_operation_use'
  ]::regclass[] LOOP
    EXECUTE format('DROP POLICY IF EXISTS v2_practice_firm ON %s', relation);
    EXECUTE format('CREATE POLICY v2_practice_firm ON %s AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id,j.id)=(%s.tenant_id,%s.job_id)))',
      relation, relation, relation);
  END LOOP;
END
$v2$;

COMMIT;
