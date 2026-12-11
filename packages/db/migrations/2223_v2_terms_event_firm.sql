-- Q74 V2-G6A B1 (V2 database only): main's 'final_check.terms_accepted' event (0735) has subject 'job' and the
-- tenant id as its ref, with the firm only in the acceptance row it was written with. Neither app.v2_audit_event_jobs
-- nor app.v2_audit_event_firm resolves it, so since 2201 let V2 accept Final Check terms every firm was refused the
-- event and Q98's "every practice audit event resolves to a firm" failed.
--
-- app.v2_audit_event_record_firm(t, e) is the firm of the terms acceptance whose audit_event_id is e: 'practice:' ||
-- its practice digest, or NULL when there is no such row or it has no digest (then the event stays hidden).
-- app.v2_audit_event_hidden is 2106's body with only that arm added before the subject-firm rule. The firm-lock
-- guard's Q98 probe resolves events the same way. Main: no-op. Tests: "Q74 terms event" in
-- tools/v2/seed.integration.test.mjs.
BEGIN;

DO $v2$
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, as 2201.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;

  CREATE OR REPLACE FUNCTION app.v2_audit_event_record_firm(t uuid, e uuid) RETURNS text
   LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
    SELECT min('practice:'||x.practice_session_digest::text) FROM app.final_check_terms_acceptance x
    WHERE x.tenant_id=t AND x.audit_event_id=e AND x.practice_session_digest IS NOT NULL
  $$;
  ALTER FUNCTION app.v2_audit_event_record_firm(uuid, uuid) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_audit_event_record_firm(uuid, uuid) FROM PUBLIC;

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
    -- Main's Final Check terms acceptance names only the tenant; its own row says which firm accepted (2207). A row
    -- with no practice digest names no firm, so the event stays hidden.
    IF app.v2_audit_event_record_firm(t, e) IS NOT NULL THEN
      RETURN NOT coalesce(app.v2_audit_event_record_firm(t, e) = firm, false);
    END IF;
    -- An audit export refusal names only the tenant.
    IF st = 'audit-export' AND sr = t::text THEN RETURN false; END IF;
    RETURN NOT coalesce(app.v2_audit_event_firm(t, st, sr) = firm, false);
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_audit_event_hidden(uuid, text, text, jsonb, uuid) FROM PUBLIC;
  ALTER FUNCTION app.v2_audit_event_hidden(uuid, text, text, jsonb, uuid) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_audit_event_hidden(uuid, text, text, jsonb, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_audit_event_hidden(uuid, text, text, jsonb, uuid) TO jobguard_runtime;
END
$v2$;
COMMIT;
