-- JOB-OWNER (migration 2389, RED firm): in the shared practice tenant a job must belong to a firm, for every runtime read
-- and write. app.job's firm rule (2001, 2106, 2229) decides a job's firm from its practice owner, or for an import from
-- the importing firm, and lets a job with neither through to every session. Every firm lock (2047 onwards) follows
-- app.job, so such a job, and every row on it, would be readable by every firm. This restrictive policy keeps a job with
-- neither out of every runtime session in the shared practice tenant: it can't be read, inserted, or updated into or out
-- of that state there. A stored job of that kind (none is written by any runtime path) stays in the table for the owner
-- roles, quarantined from every firm. Other tenants are unchanged. No grant, routine or stored row changes.
-- A no-op outside the V2 database. Safe to run twice.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  DROP POLICY IF EXISTS v2_practice_job_owner_insert ON app.job;
  DROP POLICY IF EXISTS v2_practice_job_owner_update ON app.job;
  DROP POLICY IF EXISTS v2_practice_job_owner ON app.job;
  CREATE POLICY v2_practice_job_owner ON app.job AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid
      OR practice_session_digest IS NOT NULL OR provenance = 'imported');
END
$v2$;

COMMIT;
