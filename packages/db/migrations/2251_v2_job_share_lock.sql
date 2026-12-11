-- V2-D4 job-row lock (RED): crew-brief generation holds the job row FOR SHARE, so a cancelled acceptance or a
-- closure (both take the row FOR UPDATE) either waits for the brief to commit or commits first and is then seen.
-- Runtime has no UPDATE grant on app.job and so can't take the lock itself; this owner-only definer takes it for
-- the bound firm's own job and refuses any other job before it locks anything.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.v2_job_share_lock(t uuid, j uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  DECLARE firm text := app.current_firm_profile_key();
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR t IS NULL OR j IS NULL
      OR t IS DISTINCT FROM app.current_tenant() OR firm IS NULL OR firm NOT LIKE 'practice:%' THEN
      RAISE EXCEPTION 'JOB_LOCK_REFUSED' USING ERRCODE = '42501';
    END IF;
    -- The firm check reads without a lock first, so another firm's job is never locked, not even briefly.
    -- It is app.job's v2_practice_firm rule (2135) for a practice firm.
    IF NOT EXISTS (SELECT FROM app.job x WHERE (x.tenant_id, x.id) = (t, j) AND CASE
        WHEN x.practice_session_digest IS NOT NULL THEN firm = 'practice:' || x.practice_session_digest
        WHEN x.provenance = 'imported' AND x.tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
          THEN app.v2_firm_owns_imported_job(x.tenant_id, x.id)
        ELSE true END) THEN
      RAISE EXCEPTION 'JOB_LOCK_REFUSED' USING ERRCODE = '42501';
    END IF;
    PERFORM 1 FROM app.job x WHERE (x.tenant_id, x.id) = (t, j) FOR SHARE;
  END
  $f$;
  REVOKE ALL ON FUNCTION app.v2_job_share_lock(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_job_share_lock(uuid, uuid) TO jobguard_runtime;
END
$v2$;
COMMIT;
