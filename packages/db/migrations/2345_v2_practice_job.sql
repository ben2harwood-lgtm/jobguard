-- CW-22 guided first job. A firm's practice job lives in the firm's own records, so it is marked here, and the mark
-- keeps it from ever reaching anyone or anything that counts: it is never sent, never given a customer link, never
-- accepted, never started, and no extra on it is ever approved. Its quote stays a draft the builder can preview. The
-- screens leave the job out of the firm's figures by this mark.
--
-- app.v2_practice_job: one row per marked job, firm-keyed like 2303 and firm-locked (v2_practice_firm through app.job).
-- Runtime reads its own firm's rows only and writes none. Rows are added only by app.v2_mark_practice_job,
-- for a job the current firm owns that has not been sent, accepted or started. A mark is never taken off.
-- app.v2_practice_job_guard: BEFORE INSERT on the six tables a send, link, acceptance, start or extra approval writes,
-- refusing PRACTICE_JOB_NOT_SENT for a marked job, whichever route or worker writes the row.
-- Main: no-op. Tests: the "CW-22" tests in tools/v2/seed.integration.test.mjs and FL-CW22.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  CREATE TABLE IF NOT EXISTS app.v2_practice_job (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    actor_membership_id uuid NOT NULL,
    marked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, job_id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id)
  );
  ALTER TABLE app.v2_practice_job ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_practice_job FORCE ROW LEVEL SECURITY;
  -- V2 practice firms share one backing tenant, so isolate by firm as well as tenant (2303's shape).
  DROP POLICY IF EXISTS v2_practice_job_runtime ON app.v2_practice_job;
  CREATE POLICY v2_practice_job_runtime ON app.v2_practice_job FOR SELECT TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  -- Every Ultimate table carries the firm lock: the mark is read only through the firm's own job.
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_practice_job;
  CREATE POLICY v2_practice_firm ON app.v2_practice_job AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_practice_job.tenant_id, v2_practice_job.job_id)));
  -- The definers below are owned by jobguard_migration, and FORCE RLS applies to the owner. The mark adds only the
  -- bound firm's row. The guard runs inside whatever writes a send or acceptance, a worker included, so it reads the
  -- row's own tenant and job: it learns only whether that one job is marked.
  DROP POLICY IF EXISTS v2_practice_job_mark ON app.v2_practice_job;
  CREATE POLICY v2_practice_job_mark ON app.v2_practice_job FOR INSERT TO jobguard_migration
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  DROP POLICY IF EXISTS v2_practice_job_guard ON app.v2_practice_job;
  CREATE POLICY v2_practice_job_guard ON app.v2_practice_job FOR SELECT TO jobguard_migration USING (true);
  REVOKE ALL ON app.v2_practice_job FROM PUBLIC, jobguard_identity, jobguard_worker, jobguard_shadow, jobguard_infrastructure;
  REVOKE ALL ON app.v2_practice_job FROM jobguard_runtime;
  GRANT SELECT ON app.v2_practice_job TO jobguard_runtime;

  -- Marks the current firm's own job as practice. Refused once anything has left it: a send, a customer link, an
  -- acceptance or a start. A second mark of the same job changes nothing.
  CREATE OR REPLACE FUNCTION app.v2_mark_practice_job(job uuid, actor uuid)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    t uuid := app.lp11_policy_tenant();
    firm text := app.current_firm_profile_key();
    digest text;
    state text;
  BEGIN
    IF t IS NULL OR firm IS NULL OR job IS NULL OR actor IS NULL THEN
      RAISE EXCEPTION 'PRACTICE_JOB_REFUSED' USING ERRCODE = '42501';
    END IF;
    -- The job row is locked, so a send or acceptance waiting on it sees the mark once this commits.
    SELECT j.practice_session_digest::text, j.status INTO digest, state FROM app.job j
      WHERE j.tenant_id = t AND j.id = job FOR UPDATE;
    IF digest IS NULL OR firm IS DISTINCT FROM 'practice:' || digest THEN
      RAISE EXCEPTION 'PRACTICE_JOB_REFUSED' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT 1 FROM app.v2_practice_job p WHERE p.tenant_id = t AND p.job_id = job) THEN
      RETURN;
    END IF;
    IF state NOT IN ('draft', 'quoting')
      OR EXISTS (SELECT 1 FROM app.quote_send x WHERE x.tenant_id = t AND x.job_id = job)
      OR EXISTS (SELECT 1 FROM app.customer_portal_grant x WHERE x.tenant_id = t AND x.job_id = job)
      OR EXISTS (SELECT 1 FROM app.quote_acceptance x WHERE x.tenant_id = t AND x.job_id = job)
      OR EXISTS (SELECT 1 FROM app.acceptance_event x WHERE x.tenant_id = t AND x.job_id = job)
      OR EXISTS (SELECT 1 FROM app.job_activation x WHERE x.tenant_id = t AND x.job_id = job)
      OR EXISTS (SELECT 1 FROM app.variation_approval x WHERE x.tenant_id = t AND x.job_id = job) THEN
      RAISE EXCEPTION 'PRACTICE_JOB_ALREADY_USED' USING ERRCODE = '42501';
    END IF;
    INSERT INTO app.v2_practice_job (tenant_id, job_id, firm_key, actor_membership_id) VALUES (t, job, firm, actor);
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_mark_practice_job(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_mark_practice_job(uuid, uuid) TO jobguard_runtime;

  CREATE OR REPLACE FUNCTION app.v2_practice_job_guard()
  RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  BEGIN
    IF EXISTS (SELECT 1 FROM app.v2_practice_job p WHERE p.tenant_id = NEW.tenant_id AND p.job_id = NEW.job_id) THEN
      RAISE EXCEPTION 'PRACTICE_JOB_NOT_SENT' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_practice_job_guard() FROM PUBLIC;

  DROP TRIGGER IF EXISTS v2_practice_job_guard ON app.quote_send;
  CREATE TRIGGER v2_practice_job_guard BEFORE INSERT ON app.quote_send FOR EACH ROW EXECUTE FUNCTION app.v2_practice_job_guard();
  DROP TRIGGER IF EXISTS v2_practice_job_guard ON app.customer_portal_grant;
  CREATE TRIGGER v2_practice_job_guard BEFORE INSERT ON app.customer_portal_grant FOR EACH ROW EXECUTE FUNCTION app.v2_practice_job_guard();
  DROP TRIGGER IF EXISTS v2_practice_job_guard ON app.quote_acceptance;
  CREATE TRIGGER v2_practice_job_guard BEFORE INSERT ON app.quote_acceptance FOR EACH ROW EXECUTE FUNCTION app.v2_practice_job_guard();
  DROP TRIGGER IF EXISTS v2_practice_job_guard ON app.acceptance_event;
  CREATE TRIGGER v2_practice_job_guard BEFORE INSERT ON app.acceptance_event FOR EACH ROW EXECUTE FUNCTION app.v2_practice_job_guard();
  DROP TRIGGER IF EXISTS v2_practice_job_guard ON app.job_activation;
  CREATE TRIGGER v2_practice_job_guard BEFORE INSERT ON app.job_activation FOR EACH ROW EXECUTE FUNCTION app.v2_practice_job_guard();
  DROP TRIGGER IF EXISTS v2_practice_job_guard ON app.variation_approval;
  CREATE TRIGGER v2_practice_job_guard BEFORE INSERT ON app.variation_approval FOR EACH ROW EXECUTE FUNCTION app.v2_practice_job_guard();
END
$v2$;
COMMIT;
