-- DK-01. The 2313 erase trigger still owns the source, frozen copies and review excerpts.
-- v2-after: 2313_v2_erase_saved_word_copies
BEGIN;
DO $v2$
DECLARE
  relation text;
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_variation_capture') IS NULL THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  -- Preserve the identity referenced by reviews, scope and open facts. The only exception
  -- to 0007 is a one-way removal of the payload by the owner for this exact source.
  CREATE OR REPLACE FUNCTION app.v2_proposal_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF TG_OP = 'UPDATE' AND current_user = 'jobguard_migration'
      AND current_setting('app.v2_expiring_proposal', true) = OLD.tenant_id::text || ':' || OLD.job_id::text || ':' || OLD.source_id::text
      AND OLD.proposal <> '{}'::jsonb AND NEW.proposal = '{}'::jsonb
      AND to_jsonb(NEW) - 'proposal' = to_jsonb(OLD) - 'proposal' THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'capture sources and proposals are immutable' USING ERRCODE = '55000';
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_proposal_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS job_record_proposal_immutable ON app.job_record_proposal;
  CREATE TRIGGER job_record_proposal_immutable BEFORE UPDATE OR DELETE ON app.job_record_proposal
    FOR EACH ROW EXECUTE FUNCTION app.v2_proposal_guard();

  CREATE OR REPLACE FUNCTION app.v2_clear_proposals(t uuid, j uuid, s uuid) RETURNS integer
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE changed integer;
  BEGIN
    PERFORM set_config('app.v2_expiring_proposal', t::text || ':' || j::text || ':' || s::text, true);
    WITH erased AS (
      UPDATE app.job_record_proposal SET proposal = '{}'::jsonb
        WHERE (tenant_id, job_id, source_id) = (t, j, s) AND proposal <> '{}'::jsonb RETURNING id
    ), cleared AS (
      UPDATE app.proposal_line l SET proposed_data = NULL, source_reference = '', dismissal_reason = NULL
        FROM erased WHERE (l.tenant_id, l.job_id, l.proposal_id) = (t, j, erased.id)
    ) SELECT count(*) INTO changed FROM erased;
    PERFORM set_config('app.v2_expiring_proposal', '', true);
    RETURN changed;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_clear_proposals(uuid,uuid,uuid) FROM PUBLIC;

  -- Both paths insert the checked receipt. The existing human command appends one event
  -- for the entire command, regardless of the number of sources.
  CREATE OR REPLACE FUNCTION app.v2_expire_proposal() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    PERFORM app.v2_clear_proposals(NEW.tenant_id, NEW.job_id, NEW.source_id);
    RETURN NULL;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_expire_proposal() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_expire_proposal ON app.v2_saved_words_erasure;
  CREATE TRIGGER v2_expire_proposal AFTER INSERT ON app.v2_saved_words_erasure
    FOR EACH ROW EXECUTE FUNCTION app.v2_expire_proposal();

  -- Like 0765's retention timer, a worker has no table grants or human session.
  -- Only the two private transactions below can establish this short-lived scope.
  CREATE UNLOGGED TABLE IF NOT EXISTS control_plane.v2_keeping_scope (
    transaction_id xid8 PRIMARY KEY, tenant_id uuid NOT NULL, job_id uuid, source_id uuid, audit_id uuid
  );
  REVOKE ALL ON control_plane.v2_keeping_scope FROM PUBLIC, jobguard_worker, jobguard_runtime;
  ALTER TABLE control_plane.v2_keeping_scope ENABLE ROW LEVEL SECURITY;
  ALTER TABLE control_plane.v2_keeping_scope FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_keeping_private ON control_plane.v2_keeping_scope;
  CREATE POLICY v2_keeping_private ON control_plane.v2_keeping_scope TO jobguard_migration
    USING (session_user = 'jobguard_v2_actions' AND transaction_id = pg_current_xact_id_if_assigned());

  CREATE OR REPLACE FUNCTION app.v2_keeping_tenant(kind text, ref text DEFAULT NULL) RETURNS uuid
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT tenant_id FROM control_plane.v2_keeping_scope WHERE transaction_id = pg_current_xact_id_if_assigned()
      AND CASE kind
        WHEN 'terms' THEN job_id IS NULL OR job_id::text = ref
        WHEN 'claims' THEN job_id IS NOT NULL
        WHEN 'job' THEN job_id::text = ref
        WHEN 'source' THEN source_id::text = ref
        WHEN 'head' THEN audit_id IS NOT NULL
        WHEN 'event' THEN audit_id::text = ref
        ELSE false END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_keeping_tenant(text,text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_keeping_tenant(text,text) TO jobguard_audit_writer;

  -- Discovery needs only the work history and deed answers. The existing shared-source
  -- check needs to see competing claims in the same tenant, including other firms.
  FOREACH relation IN ARRAY ARRAY['job_work_state_event','v2_job_keeping'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS v2_expiry_read ON app.%I', relation);
    EXECUTE format('CREATE POLICY v2_expiry_read ON app.%I FOR SELECT TO jobguard_migration
      USING (tenant_id = app.v2_keeping_tenant(''terms'',job_id::text))', relation);
  END LOOP;
  FOREACH relation IN ARRAY ARRAY['job_record_proposal','v2_variation_capture'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS v2_expiry_read ON app.%I', relation);
    EXECUTE format('CREATE POLICY v2_expiry_read ON app.%I FOR SELECT TO jobguard_migration
      USING (tenant_id = (SELECT app.v2_keeping_tenant(''claims'')))', relation);
  END LOOP;
  FOREACH relation IN ARRAY ARRAY['v2_saved_words_erasure','proposal_line','proposal_review',
      'proposal_review_line','final_check_processing_source'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS v2_expiry_read ON app.%I', relation);
    EXECUTE format('CREATE POLICY v2_expiry_read ON app.%I FOR SELECT TO jobguard_migration
      USING (tenant_id = app.v2_keeping_tenant(''job'',job_id::text))', relation);
  END LOOP;
  FOREACH relation IN ARRAY ARRAY['job_record_proposal','proposal_line','proposal_review_line','final_check_processing_source'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS v2_expiry_update ON app.%I', relation);
    EXECUTE format('CREATE POLICY v2_expiry_update ON app.%I FOR UPDATE TO jobguard_migration
      USING (tenant_id = app.v2_keeping_tenant(''job'',job_id::text))', relation);
  END LOOP;
  DROP POLICY IF EXISTS v2_expiry_read ON app.capture_source;
  CREATE POLICY v2_expiry_read ON app.capture_source FOR SELECT TO jobguard_migration
    USING (tenant_id = app.v2_keeping_tenant('source',id::text));
  DROP POLICY IF EXISTS v2_expiry_update ON app.capture_source;
  CREATE POLICY v2_expiry_update ON app.capture_source FOR UPDATE TO jobguard_migration
    USING (tenant_id = app.v2_keeping_tenant('source',id::text));

  -- A system action has no membership. Runtime must still supply a human actor.
  ALTER TABLE app.v2_saved_words_erasure ALTER COLUMN actor_membership_id DROP NOT NULL;
  DROP POLICY IF EXISTS v2_expiry_actor ON app.v2_saved_words_erasure;
  CREATE POLICY v2_expiry_actor ON app.v2_saved_words_erasure AS RESTRICTIVE FOR INSERT TO jobguard_runtime
    WITH CHECK (actor_membership_id IS NOT NULL);
  DROP POLICY IF EXISTS v2_expiry_insert ON app.v2_saved_words_erasure;
  CREATE POLICY v2_expiry_insert ON app.v2_saved_words_erasure FOR INSERT TO jobguard_migration
    WITH CHECK (actor_membership_id IS NULL AND tenant_id = app.v2_keeping_tenant('job',job_id::text)
      AND tenant_id = app.v2_keeping_tenant('source',source_id::text));
  DROP POLICY IF EXISTS v2_expiry_head ON audit_control.audit_head;
  CREATE POLICY v2_expiry_head ON audit_control.audit_head TO jobguard_audit_writer
    USING (tenant_id = (SELECT app.v2_keeping_tenant('head')));
  DROP POLICY IF EXISTS v2_expiry_audit ON app.audit_event;
  CREATE POLICY v2_expiry_audit ON app.audit_event TO jobguard_audit_writer
    USING (tenant_id = app.v2_keeping_tenant('event',id::text)
      AND tenant_id = app.v2_keeping_tenant('job',subject_ref) AND subject_type = 'job'
      AND actor_ref = 'system:v2-keeping' AND app.lp11_audit_event_type(audit_event) = 'v2_job_data.erase');

  -- Discovery and the check after the locks use the same London calendar boundary as 2238.
  CREATE OR REPLACE FUNCTION app.v2_keep_period_over(ended timestamptz, form text) RETURNS boolean
  LANGUAGE sql VOLATILE STRICT SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT (ended AT TIME ZONE 'Europe/London')::date
      + make_interval(years => CASE form WHEN 'deed' THEN 12 ELSE 6 END)
      <= (clock_timestamp() AT TIME ZONE 'Europe/London')::date
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_keep_period_over(timestamptz,text) FROM PUBLIC;

  CREATE OR REPLACE FUNCTION app.v2_expired_jobs()
  RETURNS TABLE(tenant_id uuid, job_id uuid, last_event uuid, contract_form text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE t uuid;
  BEGIN
    PERFORM app.lp10_assert_worker();
    FOR t IN SELECT id FROM control_plane.tenant ORDER BY id LOOP
      INSERT INTO control_plane.v2_keeping_scope(transaction_id, tenant_id) VALUES (pg_current_xact_id(), t);
      RETURN QUERY
        SELECT t, w.job_id, w.id, k.contract_form FROM (
          SELECT DISTINCT ON (e.job_id) e.job_id, e.id FROM app.job_work_state_event e
          WHERE e.tenant_id = t ORDER BY e.job_id, e.sequence DESC
        ) w CROSS JOIN LATERAL app.v2_job_keeping_terms(t,w.job_id) k
        WHERE app.v2_keep_period_over(k.ended_at,k.contract_form);
      DELETE FROM control_plane.v2_keeping_scope WHERE transaction_id = pg_current_xact_id();
    END LOOP;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_expired_jobs() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_expired_jobs() TO jobguard_worker;

  CREATE OR REPLACE FUNCTION app.v2_sweep_job(t uuid, j uuid, expected_event uuid, expected_form text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    terms record;
    s uuid;
    sources uuid[];
    changed integer := 0;
    cid uuid := gen_random_uuid();
    digest text;
  BEGIN
    PERFORM app.lp10_assert_worker();
    IF j IS NULL OR expected_event IS NULL OR expected_form IS NULL THEN RETURN false; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(t::text || ':keeping:' || j::text, 2215));
    PERFORM pg_advisory_xact_lock(hashtextextended(t::text || ':' || j::text, 144));
    INSERT INTO control_plane.v2_keeping_scope(transaction_id, tenant_id, job_id) VALUES (pg_current_xact_id(),t,j);
    SELECT * INTO terms FROM app.v2_job_keeping_terms(t,j);
    IF terms.ended_at IS NOT NULL AND terms.contract_form = expected_form
      AND expected_event = (SELECT e.id FROM app.job_work_state_event e
        WHERE (e.tenant_id,e.job_id) = (t,j) ORDER BY e.sequence DESC LIMIT 1)
      AND app.v2_keep_period_over(terms.ended_at,terms.contract_form) THEN
      sources := ARRAY(
        SELECT p.source_id FROM app.job_record_proposal p WHERE (p.tenant_id,p.job_id) = (t,j)
        UNION SELECT c.source_id FROM app.v2_variation_capture c WHERE (c.tenant_id,c.job_id) = (t,j)
        ORDER BY 1);
      digest := encode(sha256(convert_to(concat_ws(':','dk-01',t,j,expected_event,expected_form,sources),'UTF8')),'hex');
      FOREACH s IN ARRAY sources LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('v2-capture-source:' || t::text || ':' || s::text, 0));
        IF app.v2_saved_words_source_shared(t,s,j) THEN CONTINUE; END IF;
        UPDATE control_plane.v2_keeping_scope SET source_id = s WHERE transaction_id = pg_current_xact_id();
        IF EXISTS (SELECT FROM app.v2_saved_words_erasure e WHERE (e.tenant_id,e.job_id,e.source_id) = (t,j,s)) THEN
          -- A pre-2331 manual erasure already removed the words, but left the proposal.
          changed := changed + app.v2_clear_proposals(t,j,s);
        ELSE
          INSERT INTO app.v2_saved_words_erasure(tenant_id,job_id,source_id,command_id,request_digest,
            actor_membership_id,job_ended_at,contract_form,keep_until)
            VALUES (t,j,s,cid,digest,NULL,'epoch','simple','epoch');
          changed := changed + 1;
        END IF;
      END LOOP;
    END IF;
    IF changed > 0 THEN
      UPDATE control_plane.v2_keeping_scope SET audit_id = cid WHERE transaction_id = pg_current_xact_id();
      PERFORM set_config('app.tenant_id',t::text,true);
      -- Same append port as appendAuditBatch, inside the definer so the worker never
      -- receives an unrestricted audit grant. This is the last business lock.
      PERFORM app.append_audit(jsonb_build_array(jsonb_build_object(
        'id',cid,'version','audit.v1','actorRef','system:v2-keeping','eventType','v2_job_data.erase',
        'subjectType','job','subjectRef',j,'payload',jsonb_build_object(
          'references',jsonb_build_object('commandId',cid,'workEvent',expected_event,'contractForm',expected_form),
          'hashes',jsonb_build_object('request',digest),'classifications',jsonb_build_object('action','operational')))));
    END IF;
    DELETE FROM control_plane.v2_keeping_scope WHERE transaction_id = pg_current_xact_id();
    RETURN changed > 0;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_sweep_job(uuid,uuid,uuid,text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_sweep_job(uuid,uuid,uuid,text) TO jobguard_worker;
END
$v2$;
COMMIT;
