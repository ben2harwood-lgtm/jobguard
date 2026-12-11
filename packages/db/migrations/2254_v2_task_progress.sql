BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  -- V2-F1: what the builder records about a planned task on site: done, blocked or changed. Observations only:
  -- a row never satisfies a proof, completion, invoice or payment gate. Append-only; the latest row per task counts.
  -- A task keeps its progress across quote revisions (scope item and task key), and each row says which plan
  -- revision it was recorded against.
  CREATE TABLE IF NOT EXISTS app.v2_task_progress (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    command_id uuid NOT NULL,
    request_digest char(64) NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
    quote_revision_id uuid NOT NULL,
    scope_item_id uuid NOT NULL,
    task_key varchar(200) NOT NULL CHECK (btrim(task_key) <> ''),
    expected_version integer NOT NULL CHECK (expected_version BETWEEN 0 AND 2147483646),
    kind varchar(10) NOT NULL CHECK (kind IN ('done', 'blocked', 'changed')),
    note varchar(2000) NOT NULL CHECK (kind = 'done' OR btrim(note) <> ''),
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    -- A command id is the firm's, not the job's: reusing it on another job conflicts.
    PRIMARY KEY (tenant_id, command_id),
    UNIQUE (tenant_id, job_id, scope_item_id, task_key, expected_version),
    FOREIGN KEY (tenant_id, job_id, quote_revision_id) REFERENCES app.v2_work_plan (tenant_id, job_id, quote_revision_id),
    FOREIGN KEY (tenant_id, job_id, scope_item_id) REFERENCES app.scope_identity (tenant_id, job_id, id)
  );
  ALTER TABLE app.v2_task_progress ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_task_progress FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_task_progress_runtime ON app.v2_task_progress;
  CREATE POLICY v2_task_progress_runtime ON app.v2_task_progress TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_task_progress.tenant_id, v2_task_progress.job_id)
    ));
  -- Every Ultimate table carries the firm lock: a practice firm reads and writes only its own jobs' progress.
  IF NOT EXISTS (SELECT FROM pg_policy
    WHERE polrelid = 'app.v2_task_progress'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    CREATE POLICY v2_practice_firm ON app.v2_task_progress AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) =
        (v2_task_progress.tenant_id, v2_task_progress.job_id)));
  END IF;
  -- CH-2: a progress row is a site fact, so the job must be live. The service checks it first; this trigger (main's
  -- watchdog input guard, as on every watchdog input table) means a direct runtime insert can't skip it.
  DROP TRIGGER IF EXISTS a_v2_task_progress_live_before_insert ON app.v2_task_progress;
  CREATE TRIGGER a_v2_task_progress_live_before_insert BEFORE INSERT ON app.v2_task_progress
    FOR EACH ROW EXECUTE FUNCTION app.guard_watchdog_input();
  REVOKE ALL ON app.v2_task_progress FROM PUBLIC;
  GRANT SELECT, INSERT ON app.v2_task_progress TO jobguard_runtime;
END
$v2$;
COMMIT;
