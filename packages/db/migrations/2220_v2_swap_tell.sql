BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  -- V2-E6: one row per applied afternoon-check swap, written in the transaction that moves the two plan tasks,
  -- updates the affected crew briefs and asks the customer about access. The command id is the replay identity
  -- (per firm, so a reuse on another job conflicts). The outcome holds ids, versions and counts only.
  CREATE TABLE IF NOT EXISTS app.v2_swap_tell (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    command_id uuid NOT NULL,
    request_digest char(64) NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
    quote_revision_id uuid NOT NULL,
    plan_version integer NOT NULL CHECK (plan_version >= 0),
    workday date NOT NULL,
    outcome jsonb NOT NULL CHECK (jsonb_typeof(outcome) = 'object'),
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, command_id),
    -- One apply per plan version: a second swap against the same version is the plan's own conflict.
    UNIQUE (tenant_id, job_id, quote_revision_id, plan_version),
    FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id)
  );
  ALTER TABLE app.v2_swap_tell ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_swap_tell FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_swap_tell_runtime ON app.v2_swap_tell;
  CREATE POLICY v2_swap_tell_runtime ON app.v2_swap_tell TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_swap_tell.tenant_id, v2_swap_tell.job_id)
    ));
  -- Every Ultimate table carries the firm lock: a practice firm reads and records only its own jobs' swaps.
  IF NOT EXISTS (SELECT FROM pg_policy
    WHERE polrelid = 'app.v2_swap_tell'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    CREATE POLICY v2_practice_firm ON app.v2_swap_tell AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) =
        (v2_swap_tell.tenant_id, v2_swap_tell.job_id)));
  END IF;
  REVOKE ALL ON app.v2_swap_tell FROM PUBLIC;
  GRANT SELECT, INSERT ON app.v2_swap_tell TO jobguard_runtime;
END
$v2$;
COMMIT;
