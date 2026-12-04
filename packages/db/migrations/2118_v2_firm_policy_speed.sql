-- V2 seed speed (1 Dec 2026). Same answers as 2106, fewer and cheaper calls. Two hot spots in a profiled seed run:
--   * app.v2_firm_owns_imported_job walked forward from every job the firm owns, through every import, on each call
--     (130k calls, about 1.7 ms each, all through app.job's own policies). It now walks back from the one job it is
--     asked about, through the import that made it, to the job it came from, until it reaches a job that names a
--     practice session; the job is the firm's when that session is the firm's. Each step is the forward walk's own link
--     (a v3 import row, or with none, v1's frozen parties plus its succeeded adopt receipt), so the set of jobs a firm
--     owns is unchanged.
--   * app.job's v2_practice_firm policy is recreated over the new walk. Its firm key stays a live call per row, as in
--     2106: app.current_firm_profile_key() also checks the bound session is still valid, so it can't be cached for the
--     statement (a read that outlived its session would keep returning rows).
-- No table, grant or other policy changes, and nothing changes outside the V2 local database.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regprocedure('app.v2_firm_owns_imported_job(uuid,uuid)') IS NULL THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.v2_firm_owns_imported_job(t uuid, j uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    firm text := app.current_firm_profile_key();
    d text;
    owned boolean;
  BEGIN
    IF t IS NULL OR j IS NULL OR firm IS NULL OR left(firm, 9) <> 'practice:' THEN RETURN false; END IF;
    d := substr(firm, 10);
    -- Back from j: an imported job with no session of its own steps to the job it was imported from. UNION stops a cycle.
    WITH RECURSIVE chain(id) AS (
      SELECT j
      UNION
      SELECT source.id FROM chain c
      JOIN app.job cur ON cur.tenant_id = t AND cur.id = c.id
        AND cur.provenance = 'imported' AND cur.practice_session_digest IS NULL
      CROSS JOIN LATERAL (
        SELECT i.source_job_id AS id FROM app.job_import_v3 i WHERE i.tenant_id = t AND i.job_id = cur.id
        UNION
        SELECT origin.job_id FROM app.imported_job_baseline ib
        JOIN app.job_party_binding imported ON (imported.tenant_id, imported.job_id, imported.id) = (ib.tenant_id, ib.job_id, ib.party_binding_id)
        JOIN app.command_receipt rc ON rc.tenant_id = t AND rc.command_type = 'job.adopt_in_flight' AND rc.status = 'succeeded'
          AND rc.semantic_key = 'import:' || cur.id::text AND rc.result->>'jobId' = cur.id::text
        JOIN app.job_party_binding origin ON origin.tenant_id = t
          AND origin.job_id = CASE WHEN rc.result->>'sourceJobId' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN (rc.result->>'sourceJobId')::uuid END
          AND origin.job_id::text = rc.result->>'sourceJobId'
          AND origin.customer_revision_id = imported.customer_revision_id AND origin.site_revision_id = imported.site_revision_id
          AND origin.paying_party_revision_id = imported.paying_party_revision_id
        WHERE ib.tenant_id = t AND ib.job_id = cur.id
          AND NOT EXISTS (SELECT 1 FROM app.job_import_v3 i WHERE i.tenant_id = t AND i.job_id = cur.id)
      ) source
    ) SELECT EXISTS (SELECT 1 FROM chain c JOIN app.job x ON x.tenant_id = t AND x.id = c.id
        AND x.practice_session_digest = d) INTO owned;
    RETURN owned;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_firm_owns_imported_job(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_firm_owns_imported_job(uuid, uuid) TO jobguard_runtime;

  -- 2106's rule. The firm key stays a live call per row (it also checks the bound session is still valid, so a
  -- read that outlives the session stops there); only the import walk above is faster.
  DROP POLICY v2_practice_firm ON app.job;
  CREATE POLICY v2_practice_firm ON app.job AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (CASE WHEN practice_session_digest IS NOT NULL
        THEN app.current_firm_profile_key() = 'practice:' || practice_session_digest
      WHEN provenance = 'imported' AND tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
        THEN app.v2_firm_owns_imported_job(tenant_id, id)
      ELSE true END)
    WITH CHECK (CASE WHEN practice_session_digest IS NOT NULL
        THEN app.current_firm_profile_key() = 'practice:' || practice_session_digest
      WHEN provenance = 'imported' AND tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
        THEN app.v2_firm_owns_imported_job(tenant_id, id)
      ELSE true END);
END
$v2$;
COMMIT;
