-- VR-01. Run after 0694's variation row lock. 2116 already guards closed work
-- and choice withdrawals once the rejection has landed.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.v2_guard_extra_withdrawal() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    choice_id uuid;
  BEGIN
    -- A declined price can be renegotiated. A withdrawn capture cannot.
    IF EXISTS (SELECT FROM app.variation_withdrawal w
        WHERE (w.tenant_id, w.job_id, w.variation_id) = (NEW.tenant_id, NEW.job_id, NEW.variation_id)) THEN
      RAISE EXCEPTION 'VARIATION_WITHDRAWN' USING ERRCODE = '42501';
    END IF;

    -- A rejected draft, or a rejection with no recorded customer decline,
    -- must not acquire a fresh price just because its revision pointer matches.
    IF EXISTS (SELECT FROM app.variation v
        WHERE (v.tenant_id, v.job_id, v.id) = (NEW.tenant_id, NEW.job_id, NEW.variation_id)
          AND v.state = 'rejected' AND (TG_TABLE_NAME = 'variation_approval' OR NOT EXISTS (
            SELECT FROM app.variation_rejection r
            WHERE (r.tenant_id, r.job_id, r.variation_id, r.revision_id) =
                  (v.tenant_id, v.job_id, v.id, v.current_revision_id)
              AND r.reason_code = 'customer_did_not_approve'))) THEN
      RAISE EXCEPTION 'VARIATION_WITHDRAWN' USING ERRCODE = '42501';
    END IF;

    -- E9 is optional. Its intent names the old proposal before its separate
    -- reject command runs. Take the same per-choice lock as the intent writer.
    IF to_regclass('app.v2_choice_allowance') IS NULL THEN RETURN NEW; END IF;
    FOR choice_id IN
      SELECT DISTINCT a.fact_id FROM app.v2_choice_allowance a
      WHERE (a.tenant_id, a.job_id, a.proposal_id) = (NEW.tenant_id, NEW.job_id, NEW.variation_id)
    LOOP
      -- E9 can hold this lock while waiting for our variation row. Never wait back.
      IF NOT pg_try_advisory_xact_lock(hashtextextended(
          'v2-choice-allowance:' || NEW.tenant_id || ':' || NEW.job_id || ':' || choice_id, 0)) THEN
        RAISE EXCEPTION 'VARIATION_JOB_BUSY' USING ERRCODE = '40001';
      END IF;
    END LOOP;

    -- Fresh statement after locking, including older extras re-priced before 2116.
    IF EXISTS (SELECT FROM app.v2_choice_allowance a
        WHERE (a.tenant_id, a.job_id, a.withdraw_variation_id) = (NEW.tenant_id, NEW.job_id, NEW.variation_id)) THEN
      RAISE EXCEPTION 'VARIATION_WITHDRAWN_BY_CHOICE' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_guard_extra_withdrawal() FROM PUBLIC;

  CREATE OR REPLACE TRIGGER variation_revision_withdrawal_guard BEFORE INSERT ON app.variation_revision
    FOR EACH ROW EXECUTE FUNCTION app.v2_guard_extra_withdrawal();
  CREATE OR REPLACE TRIGGER variation_approval_withdrawal_guard BEFORE INSERT ON app.variation_approval
    FOR EACH ROW EXECUTE FUNCTION app.v2_guard_extra_withdrawal();
END
$v2$;
COMMIT;
