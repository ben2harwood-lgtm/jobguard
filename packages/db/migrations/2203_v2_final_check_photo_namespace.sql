-- Q74 V2-G6A B2 (V2 database only): main's Final Check worker admits a completion photo or certificate source only
-- when the job's practice digest authenticates as a session. A V2 practice job's digest is its firm's linked
-- namespace, which lp6 never authenticates as a session (0741: "Namespace digests are explicitly NON-CREDENTIALS"),
-- so on V2 every photo source came back unsupported and Final Check never completed.
--
-- app.v2_practice_namespace_live(d) answers only "is d a live linked namespace of this transaction's firm": the
-- namespace row exists, its own owner session is synthetic, not revoked and not expired, and the transaction's firm
-- key is 'practice:'||d. It grants nothing and authenticates nobody; V2's variant of the worker's photo query
-- (packages/db/src/v2-final-check-photo.ts) uses it in place of the session check, on jobguard_v2_local only.
-- Tests: "Q74 B2" in tools/v2/seed.integration.test.mjs. Main's databases: a no-op.
BEGIN;

DO $v2$
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, as 2103 and 2201.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;

  CREATE OR REPLACE FUNCTION app.v2_practice_namespace_live(d text) RETURNS boolean
   LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT current_database()='jobguard_v2_local' AND d ~ '^[0-9a-f]{64}$'
     AND app.current_firm_profile_key() IS NOT DISTINCT FROM 'practice:'||d
     AND EXISTS(SELECT 1 FROM control_plane.identity_practice_namespace n
      JOIN control_plane.practice_session s ON s.token_digest=n.owner_digest
      WHERE n.owner_digest=d AND s.environment='synthetic_demo'
       AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())
  $$;
  ALTER FUNCTION app.v2_practice_namespace_live(text) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_practice_namespace_live(text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_practice_namespace_live(text) TO jobguard_runtime;
END
$v2$;
COMMIT;
