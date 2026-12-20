-- BL-03 (pre-pilot hardening, RED money; V2 database only): a payment schedule is set only on the quote that is
-- accepted when it commits. The repository read the job's accepted quote with a plain read, so a schedule could
-- commit after a concurrent acceptance cancellation had already been checked past, and stay on a quote that was no
-- longer accepted. Acceptance and its cancellation update the app.job row under its row lock; the runtime has no
-- UPDATE grant on app.job, so it can't take a share lock itself.
--
-- This AFTER INSERT row trigger (Codex: after the row's RLS check, so a write from another tenant or firm is still
-- refused with 42501 first; a raise here still rolls the insert back) takes a share lock on the job row (as 2158's reply guard does) and then checks, in statements
-- that see whatever committed while it waited, that the job is still accepted on a document of NEW.quote_revision_id
-- with its acceptance row. Otherwise it raises SCHEDULE_ACCEPTANCE_CHANGED, which the repository maps to
-- SCHEDULE_STALE, and nothing is written. A cancellation that starts after the share lock waits until the schedule
-- commits, which is the ordinary order (set, then cancel). Tests: "BL-03" in tools/v2/seed.integration.test.mjs.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR to_regclass('app.v2_payment_schedule') IS NULL THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;
  CREATE OR REPLACE FUNCTION app.v2_payment_schedule_acceptance_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $f$
  DECLARE accepted uuid;
  BEGIN
    SELECT j.accepted_quote_version_id INTO accepted FROM app.job j
      WHERE (j.tenant_id, j.id) = (NEW.tenant_id, NEW.job_id) FOR SHARE;
    IF accepted IS NULL OR NOT EXISTS (
      SELECT FROM app.quote_document_version q
        JOIN app.quote_acceptance a ON (a.tenant_id, a.job_id, a.document_id) = (q.tenant_id, q.job_id, q.id)
      WHERE (q.tenant_id, q.job_id, q.id) = (NEW.tenant_id, NEW.job_id, accepted)
        AND q.quote_revision_id = NEW.quote_revision_id) THEN
      RAISE EXCEPTION 'SCHEDULE_ACCEPTANCE_CHANGED' USING ERRCODE = '40001';
    END IF;
    RETURN NULL;
  END $f$;
  REVOKE ALL ON FUNCTION app.v2_payment_schedule_acceptance_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_payment_schedule_acceptance_guard ON app.v2_payment_schedule;
  CREATE TRIGGER v2_payment_schedule_acceptance_guard AFTER INSERT ON app.v2_payment_schedule
    FOR EACH ROW EXECUTE FUNCTION app.v2_payment_schedule_acceptance_guard();
END
$v2$;
COMMIT;
