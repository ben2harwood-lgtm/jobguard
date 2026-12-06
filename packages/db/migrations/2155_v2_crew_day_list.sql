BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  -- V2-E8: tomorrow's list for one crew record on one job, sent at 6pm to the local practice catcher only. Built
  -- from the job's current crew briefs (unpriced). One row per crew, job and day: a re-run sends nothing twice.
  CREATE TABLE IF NOT EXISTS app.v2_crew_day_list (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    crew_id uuid NOT NULL,
    workday date NOT NULL,
    -- Practice catcher addresses only: an invented .invalid mailbox or an Ofcom drama number.
    recipient text NOT NULL CHECK (recipient ~ '^([a-z0-9._+-]{1,64}@([a-z0-9-]{1,63}\.)*invalid|\+447700900[0-9]{3})$'),
    message text NOT NULL CHECK (length(message) BETWEEN 1 AND 20000),
    message_hash char(64) NOT NULL CHECK (message_hash ~ '^[0-9a-f]{64}$'),
    actor_membership_id uuid NOT NULL,
    sent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, job_id, crew_id, workday),
    FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id)
  );
  ALTER TABLE app.v2_crew_day_list ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_crew_day_list FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_crew_day_list_runtime ON app.v2_crew_day_list;
  CREATE POLICY v2_crew_day_list_runtime ON app.v2_crew_day_list TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_crew_day_list.tenant_id, v2_crew_day_list.job_id)
    ));
  -- Every Ultimate table carries the firm lock: a practice firm reads and sends only its own jobs' lists.
  IF NOT EXISTS (SELECT FROM pg_policy
    WHERE polrelid = 'app.v2_crew_day_list'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    CREATE POLICY v2_practice_firm ON app.v2_crew_day_list AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) =
        (v2_crew_day_list.tenant_id, v2_crew_day_list.job_id)));
  END IF;
  REVOKE ALL ON app.v2_crew_day_list FROM PUBLIC;
  GRANT SELECT, INSERT ON app.v2_crew_day_list TO jobguard_runtime;
END
$v2$;
COMMIT;
