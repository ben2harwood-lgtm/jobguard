-- Q89 / V2-FL-JOB. app.job's V2 firm lock (2001) let every job with no practice_session_digest through, and that is
-- how an imported job is stored. Every table locked "through a visible job" (2001, 2025, 2047, 2068, 2089 and the
-- photo lock) inherited the opening, so a second firm sharing the practice tenant could read another firm's imported
-- job and its rows. 2102 replaces only app.job's own v2_practice_firm policy: in the shared practice tenant an imported
-- job is visible only to the firm that owns it, decided by the owned-job walk 0734 and practiceOwnedJobsSql use. An
-- imported job with no owner is visible to no practice firm. WITH CHECK is the same rule, so runtime can't write an
-- imported job it doesn't own either; imports are written by main's checked definer, which this policy doesn't apply to.
-- Nothing here changes main's policies, lp6 or any indirect lock.
BEGIN;

DO $v2$
DECLARE
  rel record;
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;

  -- Does the bound practice firm own this imported job? The walk is 0734's (and packages/db practiceOwnedJobsSql's),
  -- from the firm's own jobs through job_import_v3, or v1's frozen parties plus its succeeded adopt receipt. Definer,
  -- so the walk reads app.job without its own policy (no recursion); it reads only and returns a boolean.
  CREATE OR REPLACE FUNCTION app.v2_firm_owns_imported_job(t uuid, j uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    firm text := app.current_firm_profile_key();
    d text;
    owned boolean;
  BEGIN
    IF t IS NULL OR j IS NULL OR firm IS NULL OR left(firm, 9) <> 'practice:' THEN RETURN false; END IF;
    d := substr(firm, 10);
    WITH RECURSIVE owned_job(id) AS (
      SELECT id FROM app.job WHERE tenant_id = t AND practice_session_digest = d
      UNION
      SELECT next_job.id FROM owned_job source JOIN app.job next_job ON next_job.tenant_id = t
        AND next_job.provenance = 'imported' AND next_job.practice_session_digest IS NULL
      WHERE EXISTS (SELECT 1 FROM app.job_import_v3 i WHERE i.tenant_id = t AND i.job_id = next_job.id AND i.source_job_id = source.id)
      OR EXISTS (SELECT 1 FROM app.imported_job_baseline ib
        JOIN app.job_party_binding imported ON (imported.tenant_id, imported.job_id, imported.id) = (ib.tenant_id, ib.job_id, ib.party_binding_id)
        JOIN app.job_party_binding origin ON origin.tenant_id = t AND origin.job_id = source.id
          AND origin.customer_revision_id = imported.customer_revision_id AND origin.site_revision_id = imported.site_revision_id
          AND origin.paying_party_revision_id = imported.paying_party_revision_id
        WHERE ib.tenant_id = t AND ib.job_id = next_job.id AND NOT EXISTS (SELECT 1 FROM app.job_import_v3 i WHERE i.tenant_id = t AND i.job_id = next_job.id)
          AND EXISTS (SELECT 1 FROM app.command_receipt rc WHERE rc.tenant_id = t AND rc.command_type = 'job.adopt_in_flight' AND rc.status = 'succeeded'
            AND rc.semantic_key = 'import:' || next_job.id::text AND rc.result->>'jobId' = next_job.id::text AND rc.result->>'sourceJobId' = source.id::text))
    ) SELECT EXISTS (SELECT 1 FROM owned_job WHERE id = j) INTO owned;
    RETURN owned;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_firm_owns_imported_job(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_firm_owns_imported_job(uuid, uuid) TO jobguard_runtime;

  -- 2001's rule, except an imported job in the shared practice tenant must be the bound firm's own, for reads and writes.
  DROP POLICY v2_practice_firm ON app.job;
  CREATE POLICY v2_practice_firm ON app.job AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (CASE WHEN practice_session_digest IS NOT NULL
        THEN app.current_firm_profile_key() = 'practice:' || practice_session_digest
      WHEN provenance = 'imported' AND tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
        THEN app.v2_firm_owns_imported_job(tenant_id, id)
      ELSE true END)
    WITH CHECK (CASE WHEN practice_session_digest IS NOT NULL
        THEN app.current_firm_profile_key() = 'practice:' || practice_session_digest
      WHEN provenance = 'imported' AND tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
        THEN app.v2_firm_owns_imported_job(tenant_id, id)
      ELSE true END);

  -- Desktop P1 on aee9200f: two reads that skipped app.job's lock. app.imported_job_baseline (named in FL-3, brought
  -- in here) holds an imported job's description and accepted value under tenant isolation only; it now needs a
  -- visible job, the standard lock. app.capture_source has no job_id (the proposal points at it), and 2001 let every
  -- source but one seed id through. A source that a proposal claims is now visible only through a visible proposal,
  -- and so a visible job. The claim check is a definer so it sees every firm's proposals; it reads only.
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.imported_job_baseline'::regclass AND polname = 'v2_practice_firm') THEN
    CREATE POLICY v2_practice_firm ON app.imported_job_baseline AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (imported_job_baseline.tenant_id, imported_job_baseline.job_id)));
  END IF;

  CREATE OR REPLACE FUNCTION app.v2_capture_source_claimed(t uuid, s uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN RETURN (EXISTS (SELECT 1 FROM app.job_record_proposal p WHERE p.tenant_id = t AND p.source_id = s)); END $fn$;
  REVOKE ALL ON FUNCTION app.v2_capture_source_claimed(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_capture_source_claimed(uuid, uuid) TO jobguard_runtime;

  -- The source policy itself is created at the end, with the fail-closed rule for claims made before this migration.

  -- Desktop P1 on db6a7cf6: a source has one owning firm. A proposal may not point at a source that a proposal on a job
  -- the current firm can't see already claims, or a second firm's own proposal would make the first firm's capture
  -- text readable to it. The visibility rule is app.job's policy above, evaluated for the current firm; definer, so it
  -- sees every proposal, and as a trigger runtime can't call it. Serialised per source, so two firms can't race.
  CREATE OR REPLACE FUNCTION app.v2_capture_source_one_firm()
  RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('v2-capture-source:' || NEW.tenant_id::text || ':' || NEW.source_id::text, 0));
    IF EXISTS (SELECT 1 FROM app.job_record_proposal p JOIN app.job j ON (j.tenant_id, j.id) = (p.tenant_id, p.job_id)
      WHERE p.tenant_id = NEW.tenant_id AND p.source_id = NEW.source_id AND p.job_id <> NEW.job_id
        AND NOT (CASE WHEN j.practice_session_digest IS NOT NULL
            THEN coalesce(app.current_firm_profile_key() = 'practice:' || j.practice_session_digest, false)
          WHEN j.provenance = 'imported' AND j.tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
            THEN app.v2_firm_owns_imported_job(j.tenant_id, j.id)
          ELSE true END)) THEN
      RAISE EXCEPTION 'V2_CAPTURE_SOURCE_CLAIMED' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_capture_source_one_firm() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_capture_source_one_firm ON app.job_record_proposal;
  CREATE TRIGGER v2_capture_source_one_firm BEFORE INSERT ON app.job_record_proposal
    FOR EACH ROW EXECUTE FUNCTION app.v2_capture_source_one_firm();

  -- Desktop P1 on db6a7cf6: an import's command receipt holds the imported job's id and money (v1: accepted net value;
  -- v3: line amounts and linked jobs) under tenant isolation only, and both firms share the practice tenant. A runtime
  -- read of an import receipt ('import:<job>' or 'import-v3:<command>') now needs the job it names to be visible, so
  -- only the owning firm reads it and replays from it. A v3 receipt still in progress names no job and holds no result.
  DROP POLICY IF EXISTS v2_practice_import_receipt ON app.command_receipt;
  CREATE POLICY v2_practice_import_receipt ON app.command_receipt AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid
      OR NOT (semantic_key LIKE 'import:%' OR semantic_key LIKE 'import-v3:%')
      OR (semantic_key LIKE 'import-v3:%' AND result IS NULL)
      OR EXISTS (SELECT FROM app.job j WHERE j.tenant_id = command_receipt.tenant_id
        AND j.id::text = coalesce(command_receipt.result->>'jobId',
          CASE WHEN command_receipt.semantic_key LIKE 'import:%' THEN substr(command_receipt.semantic_key, 8) END)));

  -- Desktop P1s on 20f02a35: both practice firms share one backing tenant, so a tenant-isolated row that names a job
  -- (a command receipt's result, a decision about the job, its resolution and authorization) leaked that job's id,
  -- note text or money to the other firm. app.v2_job_hidden(tenant, job) is app.job's own rule above, evaluated for the
  -- current firm: true only for a job that exists and that firm can't see. A job not created yet (a decision recorded
  -- before its job row) is not hidden. Definer, so it sees every job; it reads only.
  CREATE OR REPLACE FUNCTION app.v2_job_hidden(t uuid, j text)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN RETURN (EXISTS (SELECT 1 FROM app.job x
    WHERE x.tenant_id = t
      AND x.id = CASE WHEN j ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN j::uuid END
      AND NOT (CASE WHEN x.practice_session_digest IS NOT NULL
          THEN coalesce(app.current_firm_profile_key() = 'practice:' || x.practice_session_digest, false)
        WHEN x.provenance = 'imported' AND x.tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
          THEN app.v2_firm_owns_imported_job(x.tenant_id, x.id)
        ELSE true END))); END $fn$;
  REVOKE ALL ON FUNCTION app.v2_job_hidden(uuid, text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_job_hidden(uuid, text) TO jobguard_runtime;

  -- The finding branch below looks a decision up by id; without this index every decision row read scans job_finding.
  CREATE INDEX IF NOT EXISTS v2_job_finding_decision ON app.job_finding (tenant_id, decision_id);

  -- One row resolver (pre-review P1 on 652ab1c0, at the coordinator's ask): the jobs an id belongs to, as a job or as
  -- the id of a row of any job table (every app table with a uuid tenant_id, job_id and id). The table list is read
  -- from the catalog as this migration runs. Each lookup goes by (tenant, id).
  EXECUTE format($def$
  CREATE OR REPLACE FUNCTION app.v2_row_jobs(t uuid, r uuid)
  RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    jobs uuid[];
  BEGIN
    IF r IS NULL THEN RETURN NULL; END IF;
    IF EXISTS (SELECT 1 FROM app.job x WHERE x.tenant_id = t AND x.id = r) THEN RETURN ARRAY[r]; END IF;
    SELECT array_agg(DISTINCT q.job) INTO jobs FROM (SELECT NULL::uuid AS job WHERE false%s) q WHERE q.job IS NOT NULL;
    RETURN jobs;
  END
  $fn$;
  $def$, (SELECT coalesce(string_agg(format(E'\n      UNION ALL SELECT x.job_id FROM %s x WHERE x.tenant_id = t AND x.id = r',
        c.oid::regclass), '' ORDER BY c.oid::regclass::text), '')
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'app' AND c.relkind IN ('r', 'p') AND c.relname <> 'job'
        AND (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = c.oid AND NOT a.attisdropped
          AND a.attname IN ('tenant_id', 'job_id', 'id') AND a.atttypid = 'uuid'::regtype) = 3));
  REVOKE ALL ON FUNCTION app.v2_row_jobs(uuid, uuid) FROM PUBLIC;
  FOR rel IN SELECT c.oid::regclass AS r, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'app' AND c.relkind = 'r' AND c.relname <> 'job'
      AND (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = c.oid AND NOT a.attisdropped
        AND a.attname IN ('tenant_id', 'job_id', 'id') AND a.atttypid = 'uuid'::regtype) = 3
      AND NOT EXISTS (SELECT FROM pg_index i WHERE i.indrelid = c.oid
        AND ((SELECT a.attname FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum = i.indkey[0]) = 'id'
          OR (i.indnatts >= 2 AND (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum = i.indkey[0]) = 'tenant_id'
            AND (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum = i.indkey[1]) = 'id'))) LOOP
    BEGIN
      EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %s (tenant_id, id)', left('v2_id_' || rel.name, 63), rel.r);
    EXCEPTION WHEN insufficient_privilege THEN NULL; -- a table the migration role doesn't own keeps its own indexes
    END;
  END LOOP;

  -- A decision's jobs: the row its subject reference starts with (a job, a quote document, an order revision, a
  -- recovery case, message or follow-up "<id>:<period>", a customer link grant, a scope item "<id>:<type>", an extra's
  -- variation and every other job row), and every job table that names the decision in a decision_id column (a
  -- finding, a due follow-up, a fee review and the rest; that list is read from the catalog too).
  EXECUTE format($def$
  CREATE OR REPLACE FUNCTION app.v2_decision_jobs(t uuid, sr text, d uuid)
  RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    ref uuid := CASE WHEN sr ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' THEN substr(sr, 1, 36)::uuid END;
    jobs uuid[];
  BEGIN
    SELECT array_agg(DISTINCT q.job) INTO jobs FROM (SELECT unnest(app.v2_row_jobs(t, ref)) AS job%s) q
    WHERE q.job IS NOT NULL;
    RETURN jobs;
  END
  $fn$;
  $def$, (SELECT coalesce(string_agg(format(
      E'\n      UNION ALL SELECT x.job_id FROM %s x WHERE x.tenant_id = t AND x.decision_id = d', c.oid::regclass), ''
      ORDER BY c.oid::regclass::text), '')
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'app' AND c.relkind IN ('r', 'p')
      AND (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = c.oid AND NOT a.attisdropped
        AND a.attname IN ('tenant_id', 'job_id', 'decision_id') AND a.atttypid = 'uuid'::regtype) = 3));
  REVOKE ALL ON FUNCTION app.v2_decision_jobs(uuid, text, uuid) FROM PUBLIC;
  FOR rel IN SELECT c.oid::regclass AS r, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'app' AND c.relkind = 'r'
      AND (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = c.oid AND NOT a.attisdropped
        AND a.attname IN ('tenant_id', 'job_id', 'decision_id') AND a.atttypid = 'uuid'::regtype) = 3 LOOP
    BEGIN
      EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %s (tenant_id, decision_id)', left('v2_dec_' || rel.name, 63), rel.r);
    EXCEPTION WHEN insufficient_privilege THEN NULL; -- a table the migration role doesn't own keeps its own indexes
    END;
  END LOOP;

  -- Default deny: in the practice tenant a decision that resolves to no job is nobody's, and one is hidden when any of
  -- its jobs is. Its authorizations, outbox rows and attempts follow it. The policies below apply this only in the
  -- practice tenant. Takes the decision's own fields, so the decision policy never reads app.decision.
  CREATE OR REPLACE FUNCTION app.v2_decision_subject_hidden(t uuid, st text, sr text, d uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    jobs uuid[] := app.v2_decision_jobs(t, sr, d);
  BEGIN
    RETURN jobs IS NULL OR EXISTS (SELECT 1 FROM unnest(jobs) AS j(id) WHERE app.v2_job_hidden(t, j.id::text));
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_decision_subject_hidden(uuid, text, text, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_decision_subject_hidden(uuid, text, text, uuid) TO jobguard_runtime;

  CREATE OR REPLACE FUNCTION app.v2_decision_hidden(t uuid, d uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN RETURN (EXISTS (SELECT 1 FROM app.decision x WHERE x.tenant_id = t AND x.id = d
    AND app.v2_decision_subject_hidden(x.tenant_id, x.subject_type, x.subject_ref, x.id))); END $fn$;
  REVOKE ALL ON FUNCTION app.v2_decision_hidden(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_decision_hidden(uuid, uuid) TO jobguard_runtime;

  -- Any receipt that names a hidden job, whatever the command and wherever it names it: a diary entry's receipt holds
  -- the job id in its result, and a finding evaluation's holds it in its semantic key with the findings in its result.
  -- A quote send's receipt names the quote document instead, so an id that is a hidden job's quote document counts too.
  -- Every id in the key or the result is checked, so receipts written before this migration are covered too. A
  -- dismissal's receipt names only the decision (desktop P1 on bb463056), so a decision id counts through its subject.
  CREATE OR REPLACE FUNCTION app.v2_receipt_hidden(t uuid, k text, r jsonb)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  -- One rule for receipts and audit events (app.v2_audit_hidden, below): every id in the key and the result is checked
  -- against hidden jobs and their quote documents, decisions, authorizations, outbox actions and recovery rows.
  AS $fn$ BEGIN RETURN app.v2_audit_hidden(t, k, r); END $fn$;
  REVOKE ALL ON FUNCTION app.v2_receipt_hidden(uuid, text, jsonb) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_receipt_hidden(uuid, text, jsonb) TO jobguard_runtime;
  DROP POLICY IF EXISTS v2_practice_job_receipt ON app.command_receipt;
  CREATE POLICY v2_practice_job_receipt ON app.command_receipt AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid
      OR NOT app.v2_receipt_hidden(tenant_id, semantic_key, result));
  -- A decision about a hidden job, and its resolution and authorization (an import's holds the accepted net value).
  DROP POLICY IF EXISTS v2_practice_job_decision ON app.decision;
  CREATE POLICY v2_practice_job_decision ON app.decision AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_decision_subject_hidden(tenant_id, subject_type, subject_ref, id));
  DROP POLICY IF EXISTS v2_practice_job_decision ON app.decision_resolution;
  CREATE POLICY v2_practice_job_decision ON app.decision_resolution AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_decision_hidden(tenant_id, decision_id));
  DROP POLICY IF EXISTS v2_practice_job_decision ON app.action_authorization;
  CREATE POLICY v2_practice_job_decision ON app.action_authorization AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_decision_hidden(tenant_id, decision_id));

  -- The outbox row holds the action itself (a quote send's recipient and rendered document, an order's amount) and has
  -- its own read grant, so it and its attempts follow their authorization (desktop P1 on bb463056).
  CREATE OR REPLACE FUNCTION app.v2_authorization_hidden(t uuid, a uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN RETURN (EXISTS (SELECT 1 FROM app.action_authorization x WHERE x.tenant_id = t AND x.id = a
    AND app.v2_decision_hidden(x.tenant_id, x.decision_id))); END $fn$;
  REVOKE ALL ON FUNCTION app.v2_authorization_hidden(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_authorization_hidden(uuid, uuid) TO jobguard_runtime;
  CREATE OR REPLACE FUNCTION app.v2_outbox_hidden(t uuid, o uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN RETURN (EXISTS (SELECT 1 FROM app.action_outbox x WHERE x.tenant_id = t AND x.id = o
    AND app.v2_authorization_hidden(x.tenant_id, x.authorization_id))); END $fn$;
  REVOKE ALL ON FUNCTION app.v2_outbox_hidden(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_outbox_hidden(uuid, uuid) TO jobguard_runtime;
  DROP POLICY IF EXISTS v2_practice_job_decision ON app.action_outbox;
  CREATE POLICY v2_practice_job_decision ON app.action_outbox AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_authorization_hidden(tenant_id, authorization_id));
  DROP POLICY IF EXISTS v2_practice_job_decision ON app.action_attempt;
  CREATE POLICY v2_practice_job_decision ON app.action_attempt AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_outbox_hidden(tenant_id, action_id));

  -- Q100 (V2-FL-AUDIT), folded here: an audit event about a hidden job. Desktop P1 on bb463056: the v3 import's event
  -- names the imported job as its subject and the source job and baseline in its payload, and runtime reads the whole
  -- tenant's chain. An event is hidden when its subject or any id in its payload is a hidden job, a quote document,
  -- decision, authorization or outbox action of one (the receipt rule, plus the action rows). Appends are unchanged:
  -- app.append_audit is its own definer, and this policy is for runtime reads only.
  CREATE OR REPLACE FUNCTION app.v2_audit_hidden(t uuid, sr text, p jsonb)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    ids uuid[];
    named uuid[];
    firm text;
  BEGIN
    -- One pass: the ids once, the jobs they name (directly or through a quote document) once, the firm once.
    SELECT array_agg(DISTINCT lower(m.id[1])::uuid) INTO ids FROM regexp_matches(sr || ' ' || coalesce(p::text, ''),
      '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'gi') AS m(id);
    IF ids IS NULL THEN RETURN false; END IF;
    -- A customer link's audit events name only its grant or session (pre-review P1 on cb445907).
    SELECT array_agg(DISTINCT x.id) INTO named FROM app.job x WHERE x.tenant_id = t AND x.id IN (
      SELECT unnest(ids) UNION SELECT q.job_id FROM app.quote_document_version q WHERE q.tenant_id = t AND q.id = ANY (ids)
      UNION SELECT g.job_id FROM app.customer_portal_grant g WHERE g.tenant_id = t AND g.id = ANY (ids)
      UNION SELECT c.job_id FROM app.customer_portal_session c WHERE c.tenant_id = t AND c.id = ANY (ids));
    IF named IS NOT NULL THEN
      firm := app.current_firm_profile_key();
      -- v2_job_hidden's rule, with the firm read once.
      IF EXISTS (SELECT 1 FROM app.job x WHERE x.tenant_id = t AND x.id = ANY (named)
        AND NOT (CASE WHEN x.practice_session_digest IS NOT NULL
            THEN coalesce(firm = 'practice:' || x.practice_session_digest, false)
          WHEN x.provenance = 'imported' AND x.tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
            THEN app.v2_firm_owns_imported_job(x.tenant_id, x.id)
          ELSE true END)) THEN RETURN true; END IF;
    END IF;
    RETURN EXISTS (SELECT 1 FROM (SELECT d.tenant_id, d.subject_type, d.subject_ref, d.id FROM app.decision d
          WHERE d.tenant_id = t AND d.id = ANY (ids) OFFSET 0) d
        WHERE app.v2_decision_subject_hidden(d.tenant_id, d.subject_type, d.subject_ref, d.id))
      OR EXISTS (SELECT 1 FROM app.action_authorization a WHERE a.tenant_id = t AND a.id = ANY (ids)
        AND app.v2_decision_hidden(a.tenant_id, a.decision_id))
      OR EXISTS (SELECT 1 FROM app.action_outbox o WHERE o.tenant_id = t AND o.id = ANY (ids)
        AND app.v2_authorization_hidden(o.tenant_id, o.authorization_id))
      -- A recovery reminder's approval receipt is keyed by its message (desktop P1 on 7068b0f7).
      OR EXISTS (SELECT 1 FROM app.recovery_message m WHERE m.tenant_id = t AND m.id = ANY (ids)
        AND app.v2_job_hidden(m.tenant_id, m.job_id::text))
      OR EXISTS (SELECT 1 FROM app.recovery_follow_up f WHERE f.tenant_id = t AND f.id = ANY (ids)
        AND app.v2_job_hidden(f.tenant_id, f.job_id::text));
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_audit_hidden(uuid, text, jsonb) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_audit_hidden(uuid, text, jsonb) TO jobguard_runtime;
  -- Desktop P1s on 9f03281f and 868ec337 and pre-review P1s on 652ab1c0, made structural at the coordinator's ask:
  -- in the shared practice tenant an audit event is hidden unless it resolves to the caller's firm. It resolves
  --   * to jobs, through any id it names that is a job, a quote document or a customer link grant or session, any job
  --     table's row recorded with it (audit_event_id: a discrepancy review, a supplier supersession), or failing
  --     those its subject as a row of any job table (v2_row_jobs: a supplier document); it shows when none is hidden;
  --   * to the decisions, authorizations and outbox actions it names, which resolve to jobs the same way (above), and
  --     hide it when any of them is hidden or resolves to nothing;
  --   * or, for the four firm-owned subjects, to the firm that owns the record: a firm profile's own key, a crew
  --     contact's or price book rate's firm_key, an audit export's v2_firm_key (or the tenant itself, for a refusal).
  -- Anything else is hidden from every firm. practice-catalog.json's auditSubjects names each subject type the code
  -- writes and how it resolves, and the seed's catalog test checks it against the code and this function.
  EXECUTE format($def$
  CREATE OR REPLACE FUNCTION app.v2_audit_event_jobs(t uuid, sr text, p jsonb, e uuid)
  RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    ids uuid[];
    subject_uuid uuid := CASE WHEN sr ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN sr::uuid END;
    jobs uuid[];
  BEGIN
    SELECT array_agg(DISTINCT lower(m.id[1])::uuid) INTO ids FROM regexp_matches(sr || ' ' || coalesce(p::text, ''),
      '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'gi') AS m(id);
    SELECT array_agg(DISTINCT q.job) INTO jobs FROM (
      SELECT x.id AS job FROM app.job x WHERE x.tenant_id = t AND x.id = ANY (ids)
      UNION ALL SELECT x.job_id FROM app.quote_document_version x WHERE x.tenant_id = t AND x.id = ANY (ids)
      UNION ALL SELECT x.job_id FROM app.customer_portal_grant x WHERE x.tenant_id = t AND x.id = ANY (ids)
      UNION ALL SELECT x.job_id FROM app.customer_portal_session x WHERE x.tenant_id = t AND x.id = ANY (ids)%s) q
    WHERE q.job IS NOT NULL;
    IF jobs IS NULL THEN jobs := app.v2_row_jobs(t, subject_uuid); END IF;
    RETURN jobs;
  END
  $fn$;
  $def$,
    (SELECT coalesce(string_agg(format(E'\n      UNION ALL SELECT x.job_id FROM %s x WHERE x.tenant_id = t AND x.audit_event_id = e',
        c.oid::regclass), '' ORDER BY c.oid::regclass::text), '')
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'app' AND c.relkind IN ('r', 'p')
        AND (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = c.oid AND NOT a.attisdropped
          AND a.attname IN ('tenant_id', 'job_id', 'audit_event_id') AND a.atttypid = 'uuid'::regtype) = 3));
  REVOKE ALL ON FUNCTION app.v2_audit_event_jobs(uuid, text, jsonb, uuid) FROM PUBLIC;

  -- The firm that owns a firm-owned event's record, or NULL.
  CREATE OR REPLACE FUNCTION app.v2_audit_event_firm(t uuid, st text, sr text)
  RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN
    -- plpgsql, so the body is read at the first call: audit_export.v2_firm_key is added further down.
    RETURN CASE st
      WHEN 'firm_profile' THEN (SELECT x.company_key FROM app.firm_profile x WHERE x.tenant_id = t AND x.company_key = sr)
      WHEN 'crew_contact' THEN (SELECT min(x.firm_key) FROM app.v2_crew_contact x WHERE x.tenant_id = t AND x.crew_id::text = sr)
      WHEN 'price_book_rate' THEN (SELECT min(x.firm_key) FROM app.v2_price_book_rate x WHERE x.tenant_id = t AND x.rate_id::text = sr)
      WHEN 'audit-export' THEN (SELECT x.v2_firm_key FROM app.audit_export x WHERE x.tenant_id = t AND x.id::text = sr)
    END;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_audit_event_firm(uuid, text, text) FROM PUBLIC;

  CREATE OR REPLACE FUNCTION app.v2_audit_event_hidden(t uuid, st text, sr text, p jsonb, e uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    jobs uuid[] := app.v2_audit_event_jobs(t, sr, p, e);
    firm text := app.current_firm_profile_key();
  BEGIN
    IF jobs IS NOT NULL THEN
      -- v2_job_hidden's rule, with the firm read once.
      IF EXISTS (SELECT 1 FROM app.job x WHERE x.tenant_id = t AND x.id = ANY (jobs)
        AND NOT (CASE WHEN x.practice_session_digest IS NOT NULL
            THEN coalesce(firm = 'practice:' || x.practice_session_digest, false)
          WHEN x.provenance = 'imported' AND x.tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
            THEN app.v2_firm_owns_imported_job(x.tenant_id, x.id)
          ELSE true END)) THEN RETURN true; END IF;
      -- The decisions, authorizations and outbox actions it names still decide (default deny, above).
      RETURN app.v2_audit_hidden(t, sr, p);
    END IF;
    IF EXISTS (SELECT 1 FROM regexp_matches(sr || ' ' || coalesce(p::text, ''),
        '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'gi') AS m(id)
      WHERE EXISTS (SELECT 1 FROM app.decision d WHERE d.tenant_id = t AND d.id = lower(m.id[1])::uuid)
        OR EXISTS (SELECT 1 FROM app.action_authorization a WHERE a.tenant_id = t AND a.id = lower(m.id[1])::uuid)
        OR EXISTS (SELECT 1 FROM app.action_outbox o WHERE o.tenant_id = t AND o.id = lower(m.id[1])::uuid)) THEN
      RETURN app.v2_audit_hidden(t, sr, p);
    END IF;
    -- An audit export refusal names only the tenant.
    IF st = 'audit-export' AND sr = t::text THEN RETURN false; END IF;
    RETURN NOT coalesce(app.v2_audit_event_firm(t, st, sr) = firm, false);
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_audit_event_hidden(uuid, text, text, jsonb, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_audit_event_hidden(uuid, text, text, jsonb, uuid) TO jobguard_runtime;
  DROP FUNCTION IF EXISTS app.v2_audit_rows_hidden(uuid, uuid);
  FOR rel IN SELECT c.oid::regclass AS r, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'app' AND c.relkind = 'r'
      AND (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = c.oid AND NOT a.attisdropped
        AND a.attname IN ('tenant_id', 'job_id', 'audit_event_id') AND a.atttypid = 'uuid'::regtype) = 3 LOOP
    BEGIN
      EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %s (tenant_id, audit_event_id)', left('v2_aud_' || rel.name, 63), rel.r);
    EXCEPTION WHEN insufficient_privilege THEN NULL; -- a table the migration role doesn't own keeps its own indexes
    END;
  END LOOP;
  DROP POLICY IF EXISTS v2_practice_job_audit ON app.audit_event;
  CREATE POLICY v2_practice_job_audit ON app.audit_event AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid
      OR NOT app.v2_audit_event_hidden(tenant_id, subject_type, subject_ref, payload, id));

  -- The audit export verifies the whole chain, so it can't read through the policy above. This checked definer returns
  -- the bound tenant's chain in order, with each hidden event cut to a stub: its sequence and its two hashes, nothing
  -- else. The stub's hashes keep the chain verifiable link by link without saying what the event was.
  CREATE OR REPLACE FUNCTION app.v2_audit_chain(t uuid)
  RETURNS TABLE (id uuid, version text, actor_ref text, event_type text, subject_type text, subject_ref text, payload jsonb,
    tenant_id uuid, sequence bigint, occurred_at timestamptz, payload_hash text, previous_hash text, event_hash text, redacted boolean)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  BEGIN
    IF t IS NULL OR t IS DISTINCT FROM nullif(current_setting('app.tenant_id', true), '')::uuid THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY SELECT
        CASE WHEN h.hidden THEN NULL ELSE e.id END, CASE WHEN h.hidden THEN NULL ELSE e.version::text END,
        CASE WHEN h.hidden THEN NULL ELSE e.actor_ref::text END, CASE WHEN h.hidden THEN NULL ELSE e.event_type::text END,
        CASE WHEN h.hidden THEN NULL ELSE e.subject_type::text END, CASE WHEN h.hidden THEN NULL ELSE e.subject_ref::text END,
        CASE WHEN h.hidden THEN NULL ELSE e.payload END, e.tenant_id, e.sequence,
        CASE WHEN h.hidden THEN NULL ELSE e.occurred_at END, CASE WHEN h.hidden THEN NULL ELSE e.payload_hash::text END,
        e.previous_hash::text, e.event_hash::text, h.hidden
      FROM app.audit_event e
      CROSS JOIN LATERAL (SELECT e.tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
        AND app.v2_audit_event_hidden(e.tenant_id, e.subject_type, e.subject_ref::text, e.payload, e.id) AS hidden) h
      WHERE e.tenant_id = t ORDER BY e.sequence;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_audit_chain(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_audit_chain(uuid) TO jobguard_runtime;

  -- Q98's catalog (tools/v2/firm-lock/practice-catalog.json) found the party revisions open: a customer revision holds
  -- the customer's name and contact details and a site revision the address, both read tenant-wide. Visibility is
  -- decided per customer or site, across all its revisions, by identityScope's rule (job-parties-repository.ts): the
  -- party is the firm's when a job it can see binds it (as customer or payer), or when the job.parties command that
  -- created or revised it names a job the firm can see. Creating, revising and binding are separate commands, so a
  -- party can sit unbound for good (pre-review P1 on 582c31f6). A party no visible job reaches is hidden: fail closed.
  -- The creating command's own INSERT needs no read, so it still writes.
  CREATE INDEX IF NOT EXISTS v2_party_binding_customer ON app.job_party_binding (tenant_id, customer_id);
  CREATE INDEX IF NOT EXISTS v2_party_binding_payer ON app.job_party_binding (tenant_id, paying_party_id);
  CREATE INDEX IF NOT EXISTS v2_party_binding_site ON app.job_party_binding (tenant_id, site_id);
  CREATE INDEX IF NOT EXISTS v2_audit_party_identity ON app.audit_event (tenant_id, ((payload -> 'references' ->> 'identityId')))
    WHERE event_type IN ('job.parties.create_customer', 'job.parties.revise_customer', 'job.parties.create_site');
  CREATE OR REPLACE FUNCTION app.v2_party_hidden(t uuid, kind text, party uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    jobs uuid[];
    firm text;
  BEGIN
    SELECT array_agg(DISTINCT j.id) INTO jobs FROM (
      SELECT b.job_id AS id FROM app.job_party_binding b WHERE kind = 'customer' AND b.tenant_id = t AND b.customer_id = party
      UNION SELECT b.job_id FROM app.job_party_binding b WHERE kind = 'customer' AND b.tenant_id = t AND b.paying_party_id = party
      UNION SELECT b.job_id FROM app.job_party_binding b WHERE kind = 'site' AND b.tenant_id = t AND b.site_id = party
      UNION SELECT e.subject_ref::uuid FROM app.audit_event e WHERE e.tenant_id = t
        AND e.event_type IN ('job.parties.create_customer', 'job.parties.revise_customer', 'job.parties.create_site')
        AND (e.payload -> 'references' ->> 'identityId') = party::text
        AND (kind = 'site') = (e.event_type = 'job.parties.create_site')
        AND e.subject_type = 'job' AND e.subject_ref ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') j;
    IF jobs IS NULL THEN RETURN true; END IF;
    firm := app.current_firm_profile_key();
    -- v2_job_hidden's rule, with the firm read once: hidden unless one of the jobs is visible.
    RETURN NOT EXISTS (SELECT 1 FROM app.job x WHERE x.tenant_id = t AND x.id = ANY (jobs)
      AND (CASE WHEN x.practice_session_digest IS NOT NULL
          THEN coalesce(firm = 'practice:' || x.practice_session_digest, false)
        WHEN x.provenance = 'imported' AND x.tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
          THEN app.v2_firm_owns_imported_job(x.tenant_id, x.id)
        ELSE true END));
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_party_hidden(uuid, text, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_party_hidden(uuid, text, uuid) TO jobguard_runtime;
  DROP POLICY IF EXISTS v2_practice_party ON app.customer_revision;
  CREATE POLICY v2_practice_party ON app.customer_revision AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_party_hidden(tenant_id, 'customer', customer_id));
  DROP POLICY IF EXISTS v2_practice_party ON app.site_revision;
  CREATE POLICY v2_practice_party ON app.site_revision AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid OR NOT app.v2_party_hidden(tenant_id, 'site', site_id));

  -- A source claimed before the one-firm trigger by proposals on two firms' jobs fails closed: while any claim sits on
  -- a job the current firm can't see, the source is hidden from that firm too. Nothing is deleted, so the rows stay
  -- for reconciliation.
  CREATE OR REPLACE FUNCTION app.v2_capture_source_hidden_claim(t uuid, s uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN RETURN (EXISTS (SELECT 1 FROM app.job_record_proposal p WHERE p.tenant_id = t AND p.source_id = s
    AND app.v2_job_hidden(p.tenant_id, p.job_id::text))); END $fn$;
  REVOKE ALL ON FUNCTION app.v2_capture_source_hidden_claim(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_capture_source_hidden_claim(uuid, uuid) TO jobguard_runtime;
  -- Desktop P1 on cb445907: a saved audit export's file holds the full events its firm could read. In the shared
  -- practice tenant it records the firm that saved it (the bound firm, filled in by the insert) and is that firm's only;
  -- an export saved before 2106, with no firm, is nobody's.
  ALTER TABLE app.audit_export ADD COLUMN IF NOT EXISTS v2_firm_key text DEFAULT app.current_firm_profile_key();
  DROP POLICY IF EXISTS v2_practice_firm ON app.audit_export;
  CREATE POLICY v2_practice_firm ON app.audit_export AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid OR v2_firm_key = app.current_firm_profile_key())
    WITH CHECK (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid OR v2_firm_key = app.current_firm_profile_key());
  -- Desktop P1 on 7068b0f7: in the shared practice tenant a source no proposal claims is nobody's, so it fails closed.
  -- The capture command writes the source and its proposal in one transaction, so a committed source is claimed; an
  -- unclaimed one is a legacy or seeded row (2001 hid the fixed practice source by id). Other tenants keep the
  -- mid-capture rule.
  DROP POLICY IF EXISTS v2_practice_firm ON app.capture_source;
  CREATE POLICY v2_practice_firm ON app.capture_source AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING ((tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid AND NOT app.v2_capture_source_claimed(tenant_id, id))
      OR (EXISTS (SELECT FROM app.job_record_proposal p WHERE (p.tenant_id, p.source_id) = (capture_source.tenant_id, capture_source.id))
        AND NOT app.v2_capture_source_hidden_claim(tenant_id, id)));
END
$v2$;
COMMIT;
