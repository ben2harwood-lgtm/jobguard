-- 2369 · DFY-1 "Done for you today" (RED, firm separation). V2 database only.
-- An insert-only record of work the app's own code did for a job: a fixed list of kinds, no free text.
-- Lines are written only by app.v2_record_done_for_you, inside the same transaction as the work.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid=to_regclass('app.job') AND polname='v2_practice_firm'
  ) THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;
  CREATE TABLE IF NOT EXISTS app.v2_done_for_you (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    job_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('prices_filled','plan_drafted','stage_due','friday_drafted')),
    item_count integer CHECK (item_count IS NULL OR item_count BETWEEN 1 AND 999),
    source_ref text NOT NULL CHECK (source_ref ~ '^[A-Za-z0-9:._-]{1,200}$'),
    happened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id,id),
    -- Each source names its kind ("plan:", "quote:", "stage:", "friday:"), so the source alone is the retry key.
    -- Outside review P2: one line per piece of work on one job. A source used on another job never hides this one,
    -- and a missing job is never answered as a duplicate: it fails the job's foreign key first.
    UNIQUE (tenant_id,job_id,source_ref),
    FOREIGN KEY (tenant_id,job_id) REFERENCES app.job(tenant_id,id),
    CHECK ((kind='prices_filled') = (item_count IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS v2_done_for_you_day ON app.v2_done_for_you(tenant_id,happened_at DESC);
  ALTER TABLE app.v2_done_for_you ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_done_for_you FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_done_for_you_runtime ON app.v2_done_for_you;
  CREATE POLICY v2_done_for_you_runtime ON app.v2_done_for_you FOR SELECT TO jobguard_runtime
    USING (tenant_id=(SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id,j.id)=(v2_done_for_you.tenant_id,v2_done_for_you.job_id)
    ));
  -- Firm lock: V2's linked practice firms share one backing tenant, so a line follows its job's firm (as 2142 does).
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid='app.v2_done_for_you'::regclass AND polname='v2_practice_firm') THEN
    CREATE POLICY v2_practice_firm ON app.v2_done_for_you AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id,j.id)=(v2_done_for_you.tenant_id,v2_done_for_you.job_id)));
  END IF;
  -- Runtime reads its own firm's lines; it never writes the table directly.
  REVOKE ALL ON app.v2_done_for_you FROM PUBLIC,jobguard_runtime;
  GRANT SELECT ON app.v2_done_for_you TO jobguard_runtime;

  -- The writer below is owned by jobguard_migration, and FORCE RLS applies to the owner: it may add only the bound
  -- tenant's rows, for a job the bound firm can see (as 2321's record policy).
  DROP POLICY IF EXISTS v2_done_for_you_record ON app.v2_done_for_you;
  CREATE POLICY v2_done_for_you_record ON app.v2_done_for_you FOR INSERT TO jobguard_migration
    WITH CHECK (tenant_id=(SELECT app.lp11_policy_tenant()) AND NOT app.v2_job_hidden(tenant_id,job_id::text));

  -- The only writer. The bound tenant must be the row's, and a job the caller's firm can't see is refused
  -- like a missing one. A retry of the same work (same kind and source) writes nothing.
  CREATE OR REPLACE FUNCTION app.v2_record_done_for_you(t uuid, j uuid, k text, source text, n integer DEFAULT NULL)
  RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'pg_catalog','app' AS $fn$
  BEGIN
    -- A job the bound firm can't see is refused here; a missing job fails the foreign key below and gets the same
    -- answer, so the reply never tells one from the other.
    IF t IS NULL OR j IS NULL OR t IS DISTINCT FROM nullif(current_setting('app.tenant_id',true),'')::uuid
      OR app.v2_job_hidden(t,j::text) THEN
      RAISE EXCEPTION 'DONE_FOR_YOU_JOB_NOT_FOUND' USING ERRCODE='42501';
    END IF;
    -- No ON CONFLICT: it would need a read policy for the owner, and the owner reads nothing here. The unique key
    -- answers a retry instead.
    BEGIN
      INSERT INTO app.v2_done_for_you(tenant_id,job_id,kind,item_count,source_ref) VALUES (t,j,k,n,source);
    EXCEPTION
      WHEN unique_violation THEN RETURN false;
      WHEN foreign_key_violation THEN RAISE EXCEPTION 'DONE_FOR_YOU_JOB_NOT_FOUND' USING ERRCODE='42501';
    END;
    RETURN true;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_record_done_for_you(uuid,uuid,text,text,integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_record_done_for_you(uuid,uuid,text,text,integer) TO jobguard_runtime;
END
$v2$;
COMMIT;
