-- V2-EXTRAS-GUARD. Extras (main's variation commands) checked only job.status, which stays 'live' after site work is
-- closed, and let "Change price" revive an extra that a customer choice (V2-E9) had withdrawn, so it could be approved
-- beside its replacement. 2116 adds one BEFORE INSERT trigger on app.variation_revision, app.variation_approval and
-- app.variation_rejection (price, approve and withdraw), in the V2 database only:
--   * it takes the job row in KEY SHARE, the lock that Close and the final-account lock (both FOR UPDATE on the job)
--     conflict with, so a closure either commits first and is seen here, or waits for this command. It doesn't wait:
--     the command already holds the variation row and the final-account lock takes the job before the variations, so
--     a busy job is a retryable conflict (VARIATION_JOB_BUSY) rather than a deadlock;
--   * it refuses any of the three once the job's latest closed/reopened event is 'closed' (JOB_WORK_CLOSED, the code
--     the work-state commands already use), except on a final-review extra, which is added after Close by design;
--   * it refuses a withdrawal once the final account is locked (VARIATION_LOCKED_BY_FINAL_ACCOUNT; 0694 already
--     refuses a price or an approval);
--   * it refuses a new price on a rejected extra that a customer choice withdrew (VARIATION_WITHDRAWN_BY_CHOICE).
--     Main's "Change price" on any other rejected extra is unchanged. E9's table forces row security, so 2116 gives this
--     definer a read-only policy on it for the bound firm's rows (and E9's own migration does the same when it runs later).
-- Final Check catches (origin 'jobguard_catch') are left alone, as 0694 leaves them. Nothing else in main changes.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  CREATE OR REPLACE FUNCTION app.v2_guard_extras() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    v_state text;
    v_origin text;
    withdrawn boolean := false;
  BEGIN
    SELECT v.state, v.origin INTO v_state, v_origin FROM app.variation v
      WHERE (v.tenant_id, v.job_id, v.id) = (NEW.tenant_id, NEW.job_id, NEW.variation_id);
    IF v_origin = 'jobguard_catch' THEN
      RETURN NEW;
    END IF;
    BEGIN
      PERFORM 1 FROM app.job j WHERE (j.tenant_id, j.id) = (NEW.tenant_id, NEW.job_id) FOR KEY SHARE NOWAIT;
    EXCEPTION WHEN lock_not_available THEN
      RAISE EXCEPTION 'VARIATION_JOB_BUSY' USING ERRCODE = '40001';
    END;
    -- Final review (origin 'final_review') is how a builder adds a forgotten line after closing site work and before the
    -- final-account lock, so closed work doesn't refuse it; the lock still does (0132, 0694 and below).
    IF v_origin IS DISTINCT FROM 'final_review' AND (SELECT e.kind FROM app.job_work_state_event e
        WHERE (e.tenant_id, e.job_id) = (NEW.tenant_id, NEW.job_id) AND e.kind IN ('closed', 'reopened')
        ORDER BY e.sequence DESC LIMIT 1) = 'closed' THEN
      RAISE EXCEPTION 'JOB_WORK_CLOSED';
    END IF;
    IF TG_TABLE_NAME = 'variation_rejection' AND EXISTS (
      SELECT FROM app.final_account_lock l WHERE (l.tenant_id, l.job_id) = (NEW.tenant_id, NEW.job_id)
    ) THEN
      RAISE EXCEPTION 'VARIATION_LOCKED_BY_FINAL_ACCOUNT' USING ERRCODE = '42501';
    END IF;
    -- E9's table is looked up by name, so this applies whether or not E9 has landed.
    IF TG_TABLE_NAME = 'variation_revision' AND v_state = 'rejected' AND to_regclass('app.v2_choice_allowance') IS NOT NULL THEN
      EXECUTE 'SELECT EXISTS (SELECT FROM app.v2_choice_allowance a WHERE (a.tenant_id, a.job_id, a.withdraw_variation_id) = ($1, $2, $3))'
        INTO withdrawn USING NEW.tenant_id, NEW.job_id, NEW.variation_id;
      IF withdrawn THEN
        RAISE EXCEPTION 'VARIATION_WITHDRAWN_BY_CHOICE' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_guard_extras() FROM PUBLIC;

  DROP TRIGGER IF EXISTS v2_extras_guard ON app.variation_revision;
  CREATE TRIGGER v2_extras_guard BEFORE INSERT ON app.variation_revision FOR EACH ROW EXECUTE FUNCTION app.v2_guard_extras();
  DROP TRIGGER IF EXISTS v2_extras_guard ON app.variation_approval;
  CREATE TRIGGER v2_extras_guard BEFORE INSERT ON app.variation_approval FOR EACH ROW EXECUTE FUNCTION app.v2_guard_extras();
  DROP TRIGGER IF EXISTS v2_extras_guard ON app.variation_rejection;
  CREATE TRIGGER v2_extras_guard BEFORE INSERT ON app.variation_rejection FOR EACH ROW EXECUTE FUNCTION app.v2_guard_extras();

  -- E9's table forces row security and gives runtime alone a policy, so this definer (its owner) would read no rows and
  -- never see a withdrawal. It may read, never write, its own firm's rows: the same bound tenant as runtime's policy.
  -- E9's migration adds the same policy when it runs after 2116.
  IF to_regclass('app.v2_choice_allowance') IS NOT NULL THEN
    EXECUTE 'DROP POLICY IF EXISTS v2_extras_guard_read ON app.v2_choice_allowance';
    EXECUTE 'CREATE POLICY v2_extras_guard_read ON app.v2_choice_allowance FOR SELECT TO jobguard_migration
      USING (tenant_id = (SELECT app.lp11_policy_tenant()))';
  END IF;
END
$v2$;
COMMIT;
