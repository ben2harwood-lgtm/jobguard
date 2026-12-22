-- v2-after: 2273_v2_deployment
-- PILOT-FC-TERMS (Ben approved the pilot wording 22 Dec 2026, 20:22 UK). Completing a final account needs the firm to
-- accept the Final Check terms first. Main stores that as terms_version 'synthetic_final_check_terms.v1', and every
-- Final Check gate checks that value, so it stays. What a pilot firm is SHOWN is different wording, and the record must
-- say which wording was accepted:
--   pilot_final_check_terms.v1 = "Pilot: Final Check looks through this job's records for work you did but didn't
--   bill. It compares them with your completed final account. Nothing is charged for it during the pilot."
-- 1. app.final_check_terms_acceptance gains wording_version: NULL (the practice wording, every existing row) or
--    'pilot_final_check_terms.v1'.
-- 2. A BEFORE INSERT trigger sets it from the database, never from the caller: the pilot wording exactly when
--    app.v2_is_pilot(), otherwise NULL. Acceptances are insert-only (no runtime UPDATE), so nothing else changes.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR to_regclass('app.final_check_terms_acceptance') IS NULL
    OR to_regprocedure('app.v2_is_pilot()') IS NULL THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  ALTER TABLE app.final_check_terms_acceptance ADD COLUMN IF NOT EXISTS wording_version text;
  ALTER TABLE app.final_check_terms_acceptance DROP CONSTRAINT IF EXISTS final_check_terms_wording_version;
  ALTER TABLE app.final_check_terms_acceptance ADD CONSTRAINT final_check_terms_wording_version
    CHECK (wording_version IS NULL OR wording_version = 'pilot_final_check_terms.v1');

  CREATE OR REPLACE FUNCTION app.v2_final_check_terms_wording() RETURNS trigger
   LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $wording$
  BEGIN
   NEW.wording_version := CASE WHEN app.v2_is_pilot() THEN 'pilot_final_check_terms.v1' END;
   RETURN NEW;
  END $wording$;
  REVOKE ALL ON FUNCTION app.v2_final_check_terms_wording() FROM PUBLIC;
  CREATE OR REPLACE TRIGGER v2_final_check_terms_wording BEFORE INSERT ON app.final_check_terms_acceptance
   FOR EACH ROW EXECUTE FUNCTION app.v2_final_check_terms_wording();
END $v2$;

COMMIT;
