-- SUP-LOCK (migration 2356, RED firm): the firm lock for the supplier document tables, carried over from the closed
-- #1324. The shared practice tenant holds several firms, and these five job-bound tables had only their tenant policy,
-- so one firm's runtime session could read another firm's supplier documents and figures with raw SQL. Each takes the
-- restrictive v2_practice_firm lock every V2 job table carries: a row is visible, and may be inserted, only when its job
-- is visible through app.job's own firm policy (2001, 2106). USING also checks new rows, so there is no WITH CHECK.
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
    'app.supplier_document',
    'app.supplier_document_version',
    'app.supplier_document_intake',
    'app.supplier_fact_proposal',
    'app.supplier_fact_revision'
  ]::regclass[] LOOP
    EXECUTE format('DROP POLICY IF EXISTS v2_practice_firm ON %s', relation);
    EXECUTE format('CREATE POLICY v2_practice_firm ON %s AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id,j.id)=(%s.tenant_id,%s.job_id)))',
      relation, relation, relation);
  END LOOP;
END
$v2$;

COMMIT;
