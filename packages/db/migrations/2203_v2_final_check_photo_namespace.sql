-- Q74 V2-G6A B2 (V2 database only): main's Final Check worker reads a job's sources in an observation read
-- (app.lp11_bind_observation_read): the shadow worker issues a single-use permit for one exact job, and the runtime
-- reader binds it to its own transaction as a control_plane.lp11_observation_scope row. That read has no lp6 request
-- binding, so app.current_firm_profile_key() is NULL there, and V2's firm policy on app.job (2106) hid every linked
-- practice job, and through the evidence policies (2025) every photo, from the worker. Final Check never completed
-- on V2.
--
-- app.v2_observation_job(t, j, d) is true only when this transaction, read by this session's own user, holds main's
-- observation scope for exactly job j of the practice tenant (main's app.lp11_observation_tenant, both by job and by
-- practice digest), the job's practice digest d is the scope's, and d is a live linked namespace (its own owner
-- session synthetic, not revoked, not expired). It reads no app table, so it can sit in app.job's policy.
-- It is false in any transaction that also holds an lp6 request binding: a request reads only through its own firm
-- (main's bind already returns early under a binding; this keeps the two from ever combining).
--
-- Only app.job's v2_practice_firm USING clause widens, by OR-ing that test into its practice arm; WITH CHECK is
-- unchanged, so nothing can be written under a scope (the observation read is READ ONLY too). Every other V2 firm
-- policy reaches the job through the existing chain. The worker's photo query uses the same test on V2 (TS:
-- packages/db/src/v2-final-check-photo.ts). Tests: "Q74 B2" in tools/v2/seed.integration.test.mjs. Main: no-op.
BEGIN;

DO $v2$
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, as 2103 and 2201.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;

  CREATE OR REPLACE FUNCTION app.v2_observation_job(t uuid, j uuid, d text) RETURNS boolean
   LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT current_database()='jobguard_v2_local'
     AND t='11111111-1111-4111-8111-111111111111'::uuid AND j IS NOT NULL AND d ~ '^[0-9a-f]{64}$'
     AND NOT app.lp11_request_binding_present()
     AND app.lp11_observation_tenant(j,NULL,false) IS NOT DISTINCT FROM t
     AND app.lp11_observation_tenant(NULL,d,true) IS NOT DISTINCT FROM t
     AND EXISTS(SELECT 1 FROM control_plane.identity_practice_namespace n
      JOIN control_plane.practice_session s ON s.token_digest=n.owner_digest
      WHERE n.owner_digest=d AND s.environment='synthetic_demo'
       AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())
  $$;
  ALTER FUNCTION app.v2_observation_job(uuid, uuid, text) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_observation_job(uuid, uuid, text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_observation_job(uuid, uuid, text) TO jobguard_runtime;

  -- 2106's policy, with only the practice arm of USING widened.
  DROP POLICY v2_practice_firm ON app.job;
  CREATE POLICY v2_practice_firm ON app.job AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (CASE WHEN practice_session_digest IS NOT NULL
        THEN app.current_firm_profile_key() = 'practice:' || practice_session_digest
          OR app.v2_observation_job(tenant_id, id, practice_session_digest::text)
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
