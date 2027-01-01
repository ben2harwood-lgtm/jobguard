-- PILOT-PROOF: a pilot builder can meet a job's proof stage with their own file.
-- Today a V2 job can only meet its proof stage with the generated practice image, and V2 refuses the
-- "no electrical work" answer, so a real pilot job could never be billed. In pilot mode only:
--  1. The proof originals table takes real files, labelled pilot_no_charge. The stage-completion and final-lock
--     guards (0734) keep requiring the exact bytes here, so no proof check changes.
--  2. Each real upload records the kind of file the builder said it is (certificate or completion photo).
--  3. A builder can answer "does this job include electrical work?" through a V2 writer (main's runs only on the
--     demo database). Who answered and when is kept. Rehearsal and practice are unchanged.
BEGIN;
DO $v2$
BEGIN
  -- The database name first, on its own: a database without app.job never reaches the policy lookup.
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  IF to_regclass('app.job') IS NULL OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = to_regclass('app.job') AND polname = 'v2_practice_firm'
  ) THEN RETURN; END IF;
  SET LOCAL ROLE jobguard_migration;

  -- 1. Real pilot originals sit beside the synthetic ones. Which label a row may carry follows the deployment.
  ALTER TABLE app.synthetic_evidence_original DROP CONSTRAINT IF EXISTS synthetic_evidence_original_environment_check;
  ALTER TABLE app.synthetic_evidence_original ADD CONSTRAINT synthetic_evidence_original_environment_check
    CHECK (environment IN ('synthetic_demo', 'pilot_no_charge'));
  CREATE OR REPLACE FUNCTION app.v2_proof_original_environment_guard()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $guard$
  BEGIN
    IF NEW.environment IS DISTINCT FROM (CASE WHEN app.v2_is_pilot() THEN 'pilot_no_charge' ELSE 'synthetic_demo' END) THEN
      RAISE EXCEPTION 'V2_PROOF_ENVIRONMENT_MISMATCH' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END $guard$;
  ALTER FUNCTION app.v2_proof_original_environment_guard() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_proof_original_environment_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_proof_original_environment ON app.synthetic_evidence_original;
  CREATE TRIGGER v2_proof_original_environment BEFORE INSERT ON app.synthetic_evidence_original
    FOR EACH ROW EXECUTE FUNCTION app.v2_proof_original_environment_guard();

  -- 2. What the builder said a real upload is. One row per upload, written with it, never changed.
  CREATE TABLE IF NOT EXISTS app.v2_proof_upload_declaration (
    tenant_id uuid NOT NULL,
    upload_id uuid NOT NULL,
    job_id uuid NOT NULL,
    declared_type text NOT NULL CHECK (declared_type IN ('electrical_certificate', 'completion_photo')),
    editor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, upload_id),
    FOREIGN KEY (tenant_id, upload_id) REFERENCES app.evidence_upload (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id)
  );
  CREATE OR REPLACE FUNCTION app.v2_proof_upload_declaration_guard()
  RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $guard$
  BEGIN
    IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'V2_PROOF_DECLARATION_IMMUTABLE' USING ERRCODE = '42501'; END IF;
    IF NOT app.v2_is_pilot() THEN RAISE EXCEPTION 'V2_PROOF_PILOT_ONLY' USING ERRCODE = '42501'; END IF;
    IF NOT EXISTS (SELECT FROM app.evidence_upload u WHERE (u.tenant_id, u.id, u.job_id) = (NEW.tenant_id, NEW.upload_id, NEW.job_id)
      AND u.scope_item_id IS NOT NULL AND u.state = 'pending') THEN
      RAISE EXCEPTION 'V2_PROOF_DECLARATION_UPLOAD' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END $guard$;
  ALTER FUNCTION app.v2_proof_upload_declaration_guard() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_proof_upload_declaration_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_proof_upload_declaration_guard ON app.v2_proof_upload_declaration;
  CREATE TRIGGER v2_proof_upload_declaration_guard BEFORE INSERT OR UPDATE OR DELETE ON app.v2_proof_upload_declaration
    FOR EACH ROW EXECUTE FUNCTION app.v2_proof_upload_declaration_guard();
  DROP TRIGGER IF EXISTS v2_proof_upload_declaration_truncate ON app.v2_proof_upload_declaration;
  CREATE TRIGGER v2_proof_upload_declaration_truncate BEFORE TRUNCATE ON app.v2_proof_upload_declaration
    FOR EACH STATEMENT EXECUTE FUNCTION app.reject_immutable_commercial_mutation();
  ALTER TABLE app.v2_proof_upload_declaration ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_proof_upload_declaration FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_proof_upload_declaration_runtime ON app.v2_proof_upload_declaration;
  CREATE POLICY v2_proof_upload_declaration_runtime ON app.v2_proof_upload_declaration TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()));
  -- The Final Check worker reads the job's sources through main's observation reader (lp11_observation_tenant), as it
  -- does app.evidence_object; it reads this row to know a photo was added by the builder. Read only.
  DROP POLICY IF EXISTS v2_proof_upload_declaration_observation ON app.v2_proof_upload_declaration;
  CREATE POLICY v2_proof_upload_declaration_observation ON app.v2_proof_upload_declaration FOR SELECT TO jobguard_runtime
    USING (tenant_id = app.lp11_observation_tenant(job_id, NULL::text));
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_proof_upload_declaration;
  CREATE POLICY v2_practice_firm ON app.v2_proof_upload_declaration AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j
      WHERE (j.tenant_id, j.id) = (v2_proof_upload_declaration.tenant_id, v2_proof_upload_declaration.job_id)))
    WITH CHECK (EXISTS (SELECT FROM app.job j
      WHERE (j.tenant_id, j.id) = (v2_proof_upload_declaration.tenant_id, v2_proof_upload_declaration.job_id)));
  REVOKE ALL ON app.v2_proof_upload_declaration FROM PUBLIC;
  GRANT SELECT, INSERT ON app.v2_proof_upload_declaration TO jobguard_runtime;

  -- 3. Who answered the electrical question, and when. Main's statement row keeps the practice membership
  -- (its foreign key is to the practice tenant); the linked builder's own membership is kept here.
  CREATE TABLE IF NOT EXISTS app.v2_proof_statement_answer (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    statement_id uuid NOT NULL,
    command_id uuid NOT NULL,
    editor_membership_id uuid NOT NULL,
    answered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, command_id),
    FOREIGN KEY (tenant_id, job_id, statement_id) REFERENCES app.job_proof_statement (tenant_id, job_id, id)
  );
  DROP TRIGGER IF EXISTS immutable ON app.v2_proof_statement_answer;
  CREATE TRIGGER immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON app.v2_proof_statement_answer
    FOR EACH STATEMENT EXECUTE FUNCTION app.reject_immutable_commercial_mutation();
  ALTER TABLE app.v2_proof_statement_answer ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_proof_statement_answer FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_proof_statement_answer_runtime ON app.v2_proof_statement_answer;
  CREATE POLICY v2_proof_statement_answer_runtime ON app.v2_proof_statement_answer FOR SELECT TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (SELECT FROM app.job j
      WHERE (j.tenant_id, j.id) = (v2_proof_statement_answer.tenant_id, v2_proof_statement_answer.job_id)));
  -- Every Ultimate table carries the firm lock (2106), so the answer is read only through the firm's own job.
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_proof_statement_answer;
  CREATE POLICY v2_practice_firm ON app.v2_proof_statement_answer AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j
      WHERE (j.tenant_id, j.id) = (v2_proof_statement_answer.tenant_id, v2_proof_statement_answer.job_id)))
    WITH CHECK (EXISTS (SELECT FROM app.job j
      WHERE (j.tenant_id, j.id) = (v2_proof_statement_answer.tenant_id, v2_proof_statement_answer.job_id)));
  DROP POLICY IF EXISTS v2_proof_statement_answer_owner ON app.v2_proof_statement_answer;
  CREATE POLICY v2_proof_statement_answer_owner ON app.v2_proof_statement_answer TO jobguard_migration
    USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
  REVOKE ALL ON app.v2_proof_statement_answer FROM PUBLIC, jobguard_runtime;
  GRANT SELECT ON app.v2_proof_statement_answer TO jobguard_runtime;

  -- The V2 answer to 0734's question, for a linked pilot builder. Authority and canChange come from 2136's
  -- app.v2_job_proof_requirement (the linked credential, the bound firm, the firm's own job). The rest follows
  -- 0734's app.answer_job_proof_statement. Two changes, both pilot rules:
  --  - "No" -> "yes" stays possible after proof was added, until the final account is locked: the certificate is
  --    then needed again (the stage becomes the electrical one). "Yes" -> "no" only while canChange.
  --  - The real builder is recorded in app.v2_proof_statement_answer. Main's checked proof.statement_recorded event is sealed here; the
  --    caller adds the v2.proof event naming the linked builder, as every other V2 proof write does.
  CREATE OR REPLACE FUNCTION app.v2_answer_job_proof_statement(credential_digest text, j uuid, c jsonb)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET timezone = 'UTC'
  AS $fn$
  DECLARE
    t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
    a uuid; editor uuid; cid uuid; digest text; prior app.command_receipt; s app.job_proof_statement;
    view jsonb; response jsonb; wanted boolean;
  BEGIN
    IF NOT app.v2_is_pilot() THEN RAISE EXCEPTION 'V2_PROOF_PILOT_ONLY' USING ERRCODE = '42501'; END IF;
    IF c->>'version' IS DISTINCT FROM 'practice-proof-command.v1' OR c->>'action' IS DISTINCT FROM 'answer_statement'
      OR c - ARRAY['version', 'action', 'commandId', 'includesElectricalWork'] <> '{}'::jsonb
      OR c->>'commandId' IS NULL OR c->>'commandId' !~ '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$'
      OR jsonb_typeof(c->'includesElectricalWork') IS DISTINCT FROM 'boolean'
    THEN RAISE EXCEPTION 'INVALID_COMMAND' USING ERRCODE = '22023'; END IF;
    -- 2136's authority: linked credential, bound firm, the firm's own job; refuses with 42501 otherwise.
    view := app.v2_job_proof_requirement(credential_digest, j, NULL);
    editor := app.v2_work_plan_editor(credential_digest);
    a := app.current_actor();
    IF editor IS NULL OR a IS NULL THEN RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501'; END IF;
    wanted := (c->>'includesElectricalWork')::boolean;
    cid := (c->>'commandId')::uuid; c := jsonb_set(c, '{commandId}', to_jsonb(cid::text));
    -- Main's request hash, receipt and checked audit, exactly (0734/0758 validate_job_proof_receipt checks each at commit).
    digest := app.final_lock_hash(jsonb_build_object('jobId', j, 'actorId', a, 'command', c));
    PERFORM 1 FROM app.job WHERE tenant_id = t AND id = j FOR SHARE;
    PERFORM pg_advisory_xact_lock(hashtextextended('job-proof:' || t::text || ':' || j::text, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('watchdog-command-id:' || t::text || ':' || cid::text, 0));
    -- Read the requirement again under the job-proof lock every proof writer takes: an upload or stage completion that
    -- committed while this call waited must count (the first read only checked authority).
    view := app.v2_job_proof_requirement(credential_digest, j, NULL);
    SELECT * INTO prior FROM app.command_receipt WHERE tenant_id = t AND command_id = cid;
    IF FOUND THEN
      IF prior.command_type <> 'proof.statement' OR prior.status <> 'succeeded' OR prior.actor_membership_id <> a
        OR prior.semantic_key <> 'proof-statement:' || j::text || ':' || cid::text OR prior.request_hash <> digest
        OR prior.result->>'jobId' IS DISTINCT FROM j::text
      THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = '23505'; END IF;
      RETURN prior.result;
    END IF;
    IF EXISTS (SELECT 1 FROM app.watchdog_command_identity WHERE tenant_id = t AND command_id = cid)
      OR EXISTS (SELECT 1 FROM app.evidence_upload WHERE tenant_id = t AND id = cid)
      OR EXISTS (SELECT 1 FROM app.stage_completion WHERE tenant_id = t AND command_id = cid)
    THEN RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT' USING ERRCODE = '23505'; END IF;
    PERFORM app.require_watchdog_live(j);
    IF EXISTS (SELECT 1 FROM app.final_account_lock WHERE tenant_id = t AND job_id = j) THEN
      RAISE EXCEPTION 'PROOF_STATEMENT_FROZEN' USING ERRCODE = '55000';
    END IF;
    SELECT * INTO s FROM app.job_proof_statement WHERE tenant_id = t AND job_id = j ORDER BY revision DESC LIMIT 1;
    -- Only an answer towards the certificate (the requirement with no answer yet) may follow added proof; any other
    -- change needs canChange.
    IF NOT (view->>'canChange')::boolean AND NOT (wanted AND (s.id IS NULL OR NOT s.includes_electrical_work))
      AND (s.id IS NULL OR s.includes_electrical_work IS DISTINCT FROM wanted)
    THEN RAISE EXCEPTION 'PROOF_STATEMENT_FROZEN' USING ERRCODE = '55000'; END IF;
    IF s.id IS NULL OR s.includes_electrical_work IS DISTINCT FROM wanted THEN
      INSERT INTO app.job_proof_statement (tenant_id, job_id, id, revision, includes_electrical_work, membership_id)
        VALUES (t, j, gen_random_uuid(), coalesce(s.revision, 0) + 1, wanted, a) RETURNING * INTO s;
    END IF;
    INSERT INTO app.v2_proof_statement_answer (tenant_id, job_id, statement_id, command_id, editor_membership_id)
      VALUES (t, j, s.id, cid, editor);
    INSERT INTO app.watchdog_command_identity (tenant_id, command_id, job_id, command_type, request_hash)
      VALUES (t, cid, j, 'proof.statement', digest);
    response := jsonb_build_object('version', 'practice-proof-statement-result.v1', 'jobId', j,
      'statement', jsonb_build_object('id', s.id, 'includesElectricalWork', s.includes_electrical_work, 'membershipId', s.membership_id,
        'recordedAt', s.recorded_at));
    INSERT INTO app.command_receipt (tenant_id, command_id, command_type, semantic_key, request_hash, status, result, actor_membership_id, completed_at)
      VALUES (t, cid, 'proof.statement', 'proof-statement:' || j::text || ':' || cid::text, digest, 'succeeded', response, a, clock_timestamp());
    PERFORM app.lp4_seal_audit(jsonb_build_array(jsonb_build_object('id', gen_random_uuid(), 'version', 'audit.v1',
      'actorRef', 'membership:' || a::text, 'eventType', 'proof.statement_recorded', 'subjectType', 'job', 'subjectRef', j::text,
      'payload', jsonb_build_object('references', jsonb_build_object('statementId', s.id, 'commandId', cid),
        'hashes', jsonb_build_object('requestHash', digest)))), 'checked_operation');
    RETURN response;
  END $fn$;
  ALTER FUNCTION app.v2_answer_job_proof_statement(text, uuid, jsonb) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_answer_job_proof_statement(text, uuid, jsonb) FROM PUBLIC, jobguard_identity, jobguard_infrastructure;
  GRANT EXECUTE ON FUNCTION app.v2_answer_job_proof_statement(text, uuid, jsonb) TO jobguard_runtime;

  -- 4. A finished Final Check never says it found nothing when it couldn't look. For one saved run (its run binding names its frozen manifest), how many of its
  --    frozen sources are a proof file the builder added (step 2's declaration), which the Final Check does not read.
  --    Both inputs are insert-only, so the answer for a run never changes. Only the session's own firm's job counts:
  --    the same firm key as 2106's job policy, so another firm's job answers NULL, like a job that doesn't exist.
  -- The reader below runs as this migration's owner, which FORCE row security holds to its own policies: it may read
  -- the session's own tenant's declarations for its own firm's jobs (2106's job rule), read only.
  DROP POLICY IF EXISTS v2_proof_upload_declaration_final_check ON app.v2_proof_upload_declaration;
  CREATE POLICY v2_proof_upload_declaration_final_check ON app.v2_proof_upload_declaration FOR SELECT TO jobguard_migration
    USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid AND NOT app.v2_job_hidden(tenant_id, job_id::text));
  CREATE OR REPLACE FUNCTION app.v2_final_check_not_read(t uuid, j uuid, run uuid)
  RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    -- NULL is "unknown": not this firm's job, or no saved binding for this run (outside review A7.4: never a zero).
    SELECT CASE WHEN NOT EXISTS (SELECT FROM app.job job WHERE (job.tenant_id, job.id) = (t, j)
        AND job.practice_session_digest IS NOT NULL AND app.current_firm_profile_key() = 'practice:' || job.practice_session_digest)
      OR NOT EXISTS (SELECT FROM app.final_check_run_binding b WHERE (b.tenant_id, b.job_id, b.run_id) = (t, j, run))
      THEN NULL ELSE (
      SELECT count(*)::integer FROM app.final_check_processing_source s
      JOIN app.evidence_object e ON (e.tenant_id, e.job_id, e.id) = (s.tenant_id, s.job_id, s.source_ref)
      JOIN app.v2_proof_upload_declaration d ON (d.tenant_id, d.job_id, d.upload_id) = (e.tenant_id, e.job_id, e.upload_id)
      WHERE (s.tenant_id, s.job_id) = (t, j)
        AND s.manifest_id = (SELECT b.manifest_id FROM app.final_check_run_binding b WHERE (b.tenant_id, b.job_id, b.run_id) = (t, j, run))) END
  $fn$;
  ALTER FUNCTION app.v2_final_check_not_read(uuid, uuid, uuid) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_final_check_not_read(uuid, uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_final_check_not_read(uuid, uuid, uuid) TO jobguard_runtime;
END $v2$;
COMMIT;
