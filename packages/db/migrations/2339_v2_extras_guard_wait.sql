-- v2-after: 2116_v2_extras_guard
-- H1 EX-03 (migration 2339): 2116's Extras guard takes the job row FOR KEY SHARE NOWAIT, so any other command that
-- held the job FOR UPDATE for a moment made a customer's or builder's extra decision fail as "busy". 2339 re-installs
-- app.v2_guard_extras() with the same checks in the same order; the only change is that the NOWAIT is retried for up
-- to about a second before VARIATION_JOB_BUSY. Triggers, owner and grants are 2116's and are left as they are.
-- The customer portal's wording for JOB_WORK_CLOSED and VARIATION_JOB_BUSY is in apps/api (customer-variation.ts).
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
    attempts integer := 0;
  BEGIN
    SELECT v.state, v.origin INTO v_state, v_origin FROM app.variation v
      WHERE (v.tenant_id, v.job_id, v.id) = (NEW.tenant_id, NEW.job_id, NEW.variation_id);
    IF v_origin = 'jobguard_catch' THEN
      RETURN NEW;
    END IF;
    -- H1 EX-03: a short hold by any other command on the job is waited out (up to about a second, in 50 ms steps)
    -- rather than reported as busy. Only a hold that outlasts that, such as Close or the final-account lock taking the
    -- job and then waiting on this command's extra, is the retryable VARIATION_JOB_BUSY; it is still never a lock wait,
    -- so the deadlock 2116 avoids stays avoided.
    LOOP
      BEGIN
        PERFORM 1 FROM app.job j WHERE (j.tenant_id, j.id) = (NEW.tenant_id, NEW.job_id) FOR KEY SHARE NOWAIT;
        EXIT;
      EXCEPTION WHEN lock_not_available THEN
        attempts := attempts + 1;
        IF attempts >= 20 THEN
          RAISE EXCEPTION 'VARIATION_JOB_BUSY' USING ERRCODE = '40001';
        END IF;
        PERFORM pg_sleep(0.05);
      END;
    END LOOP;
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
END
$v2$;

COMMIT;
