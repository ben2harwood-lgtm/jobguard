-- v2-after: 2068_v2_rams_draft, 2273_v2_deployment
-- CW-46 plan area (pilot). 2068's app.v2_rams_draft pins every saved RAMS version to environment 'synthetic_demo'.
-- In the V2 pilot a builder's RAMS is a real safety document for a real job, so it must not say it is practice data.
-- 1. The snapshot rule accepts 'synthetic_demo' or 'pilot_no_charge'; every other part of 2068's rule is unchanged.
-- 2. An insert trigger matches the mode to the database: 'pilot_no_charge' only when app.v2_is_pilot(), and
--    'synthetic_demo' only when it is not. Rows are insert-only (runtime has SELECT, INSERT), so nothing else changes.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR to_regclass('app.v2_rams_draft') IS NULL
    OR to_regprocedure('app.v2_is_pilot()') IS NULL THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  ALTER TABLE app.v2_rams_draft DROP CONSTRAINT IF EXISTS v2_rams_draft_check;
  ALTER TABLE app.v2_rams_draft ADD CONSTRAINT v2_rams_draft_check CHECK ((
    jsonb_typeof(snapshot) = 'object'
    AND snapshot->>'version' = 'rams-draft.v1'
    AND snapshot->>'environment' IN ('synthetic_demo','pilot_no_charge')
    AND snapshot->>'status' IN ('draft','signed')
    AND snapshot->>'jobId' = job_id::text
    AND (snapshot->>'revision')::integer = revision
    AND snapshot->>'quoteRevisionId' = quote_revision_id::text
    AND (snapshot->>'planVersion')::integer = plan_version
    AND snapshot->>'actorMembershipId' = actor_membership_id::text
    AND jsonb_typeof(snapshot->'sections') = 'array'
    AND (snapshot->>'status' <> 'signed' OR
      (snapshot->>'signedBy' = actor_membership_id::text AND snapshot->>'signedAt' IS NOT NULL AND length(btrim(snapshot->>'signedName')) BETWEEN 1 AND 100))
  ) IS TRUE);

  CREATE OR REPLACE FUNCTION app.v2_rams_draft_mode_guard() RETURNS trigger
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $guard$
  BEGIN
   IF (NEW.snapshot->>'environment' = 'pilot_no_charge') IS DISTINCT FROM app.v2_is_pilot() THEN
    RAISE EXCEPTION 'RAMS_MODE_MISMATCH' USING ERRCODE='42501';
   END IF;
   RETURN NEW;
  END $guard$;
  REVOKE ALL ON FUNCTION app.v2_rams_draft_mode_guard() FROM PUBLIC;
  CREATE OR REPLACE TRIGGER v2_rams_draft_mode_guard BEFORE INSERT OR UPDATE OF snapshot ON app.v2_rams_draft
    FOR EACH ROW EXECUTE FUNCTION app.v2_rams_draft_mode_guard();
END
$v2$;
COMMIT;
