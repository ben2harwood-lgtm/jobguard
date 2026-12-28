-- The identity role's read of the V2 pilot marker. 2273 granted jobguard_identity EXECUTE on app.v2_is_pilot(), but
-- that role has no USAGE on schema app, so its call failed with 42501 and a pilot owner could never enter their firm
-- (POST /api/auth/practice -> enterLinkedPracticeCompany -> requireV2Features on the identity pool).
-- This adds identity.v2_is_pilot(), a definer wrapper the identity role may call, and does NOT widen schema app.
-- Rehearsal: unchanged (the wrapper answers false there, exactly as app.v2_is_pilot() does).
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION identity.v2_is_pilot() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
    AS $fn$ SELECT app.v2_is_pilot() $fn$;
  ALTER FUNCTION identity.v2_is_pilot() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION identity.v2_is_pilot() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION identity.v2_is_pilot() TO jobguard_identity;
END $v2$;

COMMIT;
