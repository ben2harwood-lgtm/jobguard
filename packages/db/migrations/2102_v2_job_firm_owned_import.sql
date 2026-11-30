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

  -- A decision is about a hidden job when its subject is that job, a quote document of it (a quote send or acceptance
  -- names the recipient, customer and price), a purchase order revision or recovery message on it (desktop P1 on
  -- bb463056: a merchant order's approval named the supplier and amount), or it is a finding's decision on that job.
  -- Takes the decision's own fields, so the decision policy below never reads app.decision.
  CREATE OR REPLACE FUNCTION app.v2_decision_subject_hidden(t uuid, st text, sr text, d uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN RETURN ((st = 'job' AND app.v2_job_hidden(t, sr))
    OR (st = 'quote_document' AND EXISTS (SELECT 1 FROM app.quote_document_version q
      WHERE q.tenant_id = t AND q.id = CASE WHEN sr ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN sr::uuid END AND app.v2_job_hidden(q.tenant_id, q.job_id::text)))
    OR (st = 'purchase_order' AND EXISTS (SELECT 1 FROM app.purchase_order_revision p
      WHERE p.tenant_id = t AND p.id = CASE WHEN sr ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN sr::uuid END AND app.v2_job_hidden(p.tenant_id, p.job_id::text)))
    OR (st = 'recovery_message' AND EXISTS (SELECT 1 FROM app.recovery_message m
      WHERE m.tenant_id = t AND m.id = CASE WHEN sr ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN sr::uuid END AND app.v2_job_hidden(m.tenant_id, m.job_id::text)))
    OR EXISTS (SELECT 1 FROM app.job_finding f WHERE f.tenant_id = t AND f.decision_id = d
      AND app.v2_job_hidden(f.tenant_id, f.job_id::text))); END $fn$;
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
  AS $fn$
  DECLARE
    named uuid[];
    firm text;
  BEGIN
    IF EXISTS (SELECT 1 FROM app.decision d WHERE d.tenant_id = t AND d.id IN (
        SELECT lower(m.id[1])::uuid FROM regexp_matches(k || ' ' || coalesce(r::text, ''),
          '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'gi') AS m(id))
      AND app.v2_decision_subject_hidden(d.tenant_id, d.subject_type, d.subject_ref, d.id)) THEN
      RETURN true;
    END IF;
    -- The jobs this receipt names, directly or through a quote document. Most ids in a result are not jobs, so the job
    -- rows are found first and the firm is read once, rather than v2_job_hidden per id (a seed run made 20 per receipt).
    SELECT array_agg(DISTINCT x.id) INTO named FROM app.job x
      WHERE x.tenant_id = t AND x.id IN (
        SELECT u.id FROM (SELECT DISTINCT lower(m.id[1])::uuid AS id FROM regexp_matches(k || ' ' || coalesce(r::text, ''),
          '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'gi') AS m(id)) u
        UNION SELECT q.job_id FROM app.quote_document_version q WHERE q.tenant_id = t AND q.id IN (
          SELECT lower(m.id[1])::uuid FROM regexp_matches(k || ' ' || coalesce(r::text, ''),
            '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', 'gi') AS m(id)));
    IF named IS NULL THEN RETURN false; END IF;
    firm := app.current_firm_profile_key();
    -- v2_job_hidden's rule, with the firm read once.
    RETURN EXISTS (SELECT 1 FROM app.job x WHERE x.tenant_id = t AND x.id = ANY (named)
      AND NOT (CASE WHEN x.practice_session_digest IS NOT NULL
          THEN coalesce(firm = 'practice:' || x.practice_session_digest, false)
        WHEN x.provenance = 'imported' AND x.tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
          THEN app.v2_firm_owns_imported_job(x.tenant_id, x.id)
        ELSE true END));
  END
  $fn$;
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
  DROP POLICY IF EXISTS v2_practice_firm ON app.capture_source;
  CREATE POLICY v2_practice_firm ON app.capture_source AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING (NOT app.v2_capture_source_claimed(tenant_id, id)
      OR (EXISTS (SELECT FROM app.job_record_proposal p WHERE (p.tenant_id, p.source_id) = (capture_source.tenant_id, capture_source.id))
        AND NOT app.v2_capture_source_hidden_claim(tenant_id, id)));
END
$v2$;
COMMIT;
