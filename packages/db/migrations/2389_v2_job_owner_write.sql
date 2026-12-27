-- JOB-OWNER-WRITE (migration 2389, RED firm): a job written by a runtime session into the shared practice tenant must
-- name its firm. app.job's firm rule (2001, 2106, 2229) decides a job's firm from its practice owner, or for an import
-- from the importing firm; a job with neither belongs to no firm, and every firm lock (2047 onwards) follows app.job. So
-- runtime may insert a job into the shared practice tenant only with a practice owner or as an import, and an update may
-- not take a job out of those two kinds. The firm rule itself already checks that the owner is the bound firm.
-- Other tenants are unchanged. Reads are unchanged (USING true on update), and no grant, routine or stored row changes.
-- A no-op outside the V2 database. Safe to run twice.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  DROP POLICY IF EXISTS v2_practice_job_owner_insert ON app.job;
  CREATE POLICY v2_practice_job_owner_insert ON app.job AS RESTRICTIVE FOR INSERT TO jobguard_runtime
    WITH CHECK (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid
      OR practice_session_digest IS NOT NULL OR provenance = 'imported');

  DROP POLICY IF EXISTS v2_practice_job_owner_update ON app.job;
  CREATE POLICY v2_practice_job_owner_update ON app.job AS RESTRICTIVE FOR UPDATE TO jobguard_runtime
    USING (true)
    WITH CHECK (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid
      OR practice_session_digest IS NOT NULL OR provenance = 'imported');
END
$v2$;

COMMIT;
