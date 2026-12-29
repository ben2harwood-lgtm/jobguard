-- FM-M1: pilot usage counters, firm-locked, with no outside analytics.
-- One insert-only table of pilot events, which the 3 Jan pilot gates read:
--   who started, who reopened a job unaided, who came back for a second job, who needed help, and which quotes were
--   abandoned.
-- A row holds:
--   - the firm key;
--   - the acting membership;
--   - the event (one of a fixed set);
--   - the job;
--   - a one-way session reference;
--   - the time.
-- It holds no free text, names, amounts or contents.
-- Rows are written only when app.v2_is_pilot() is true. On rehearsal and seed databases every writer returns at once,
-- so CI never writes one.
-- Writers:
--   - app.v2_pilot_record_event(): runtime's only access. The firm, tenant and actor come from the bound request,
--     never from the caller.
--   - app.v2_pilot_mark_abandoned_quotes(): the operator's nightly job, run as jobguard_migration.
--   - app.v2_pilot_record_assist(): the operator's assist note, run as jobguard_migration.
--   Each one calls app.v2_pilot_event_write(), which checks that the job belongs to the firm.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR to_regclass('app.v2_deployment') IS NULL THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE TABLE IF NOT EXISTS app.v2_pilot_event (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    event text NOT NULL CHECK (event IN ('job_started', 'job_reopened', 'second_job_started', 'help_needed', 'quote_abandoned')),
    -- Who wrote it: the builder's own request, the operator's assist note, or the nightly count.
    recorded_by text NOT NULL CHECK (recorded_by IN ('builder', 'operator', 'nightly')),
    actor_membership_id uuid,
    job_id uuid,
    -- sha256 of the builder's session, salted by purpose: tells two sessions apart, and nothing else.
    session_ref text CHECK (session_ref ~ '^[a-f0-9]{64}$'),
    days_since_first_acceptance integer CHECK (days_since_first_acceptance BETWEEN 0 AND 36500),
    draft_revision integer CHECK (draft_revision >= 0),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id),
    CHECK ((recorded_by = 'builder') = (actor_membership_id IS NOT NULL)),
    CHECK (CASE event
      WHEN 'job_started' THEN recorded_by = 'builder' AND job_id IS NOT NULL AND session_ref IS NOT NULL
        AND days_since_first_acceptance IS NULL AND draft_revision IS NULL
      WHEN 'job_reopened' THEN recorded_by = 'builder' AND job_id IS NOT NULL AND session_ref IS NOT NULL
        AND days_since_first_acceptance IS NULL AND draft_revision IS NULL
      WHEN 'second_job_started' THEN recorded_by = 'builder' AND job_id IS NOT NULL AND session_ref IS NOT NULL
        AND draft_revision IS NULL
      WHEN 'help_needed' THEN recorded_by IN ('builder', 'operator') AND session_ref IS NOT NULL
        AND days_since_first_acceptance IS NULL AND draft_revision IS NULL
      WHEN 'quote_abandoned' THEN recorded_by = 'nightly' AND job_id IS NOT NULL AND session_ref IS NULL
        AND days_since_first_acceptance IS NULL AND draft_revision IS NOT NULL
      ELSE false END)
  );
  -- Each fact is counted once, so a retry or a second run adds nothing.
  CREATE UNIQUE INDEX IF NOT EXISTS v2_pilot_event_started ON app.v2_pilot_event (tenant_id, firm_key, job_id)
    WHERE event = 'job_started';
  CREATE UNIQUE INDEX IF NOT EXISTS v2_pilot_event_second_job ON app.v2_pilot_event (tenant_id, firm_key)
    WHERE event = 'second_job_started';
  CREATE UNIQUE INDEX IF NOT EXISTS v2_pilot_event_reopened ON app.v2_pilot_event (tenant_id, firm_key, job_id, session_ref)
    WHERE event = 'job_reopened';
  CREATE UNIQUE INDEX IF NOT EXISTS v2_pilot_event_help ON app.v2_pilot_event (tenant_id, firm_key, session_ref)
    WHERE event = 'help_needed';
  CREATE UNIQUE INDEX IF NOT EXISTS v2_pilot_event_abandoned ON app.v2_pilot_event (tenant_id, firm_key, job_id, draft_revision)
    WHERE event = 'quote_abandoned';

  ALTER TABLE app.v2_pilot_event ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_pilot_event FORCE ROW LEVEL SECURITY;
  -- Runtime holds no privilege on the table: it writes only through app.v2_pilot_record_event and never reads it.
  -- The policies still carry the tenant rule and the firm lock, as every Ultimate table does.
  DROP POLICY IF EXISTS v2_pilot_event_runtime ON app.v2_pilot_event;
  CREATE POLICY v2_pilot_event_runtime ON app.v2_pilot_event TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.v2_pilot_event'::regclass AND polname = 'v2_practice_firm') THEN
    CREATE POLICY v2_practice_firm ON app.v2_pilot_event AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (firm_key = (SELECT app.current_firm_profile_key()))
      WITH CHECK (firm_key = (SELECT app.current_firm_profile_key()));
  END IF;
  -- The operator's report and the writers below run as the owning migration role.
  DROP POLICY IF EXISTS v2_pilot_event_operator ON app.v2_pilot_event;
  CREATE POLICY v2_pilot_event_operator ON app.v2_pilot_event TO jobguard_migration USING (true) WITH CHECK (true);
  REVOKE ALL ON app.v2_pilot_event FROM PUBLIC, jobguard_runtime, jobguard_identity, jobguard_worker, jobguard_shadow,
    jobguard_infrastructure;

  -- Insert-only: no update, delete or truncate, by anyone, the owner included.
  CREATE OR REPLACE FUNCTION app.v2_pilot_event_immutable() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    RAISE EXCEPTION 'V2_PILOT_EVENT_IMMUTABLE' USING ERRCODE = '42501';
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_event_immutable() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_pilot_event_immutable ON app.v2_pilot_event;
  CREATE TRIGGER v2_pilot_event_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON app.v2_pilot_event
    FOR EACH STATEMENT EXECUTE FUNCTION app.v2_pilot_event_immutable();

  -- Does this job belong to this firm? A captured job carries its firm's practice digest. An imported job with no digest
  -- belongs to the bound firm when 2135's rule says so; with no bound firm (the nightly count) it is never matched.
  CREATE OR REPLACE FUNCTION app.v2_pilot_event_job_owned(t uuid, firm text, j uuid) RETURNS boolean
    LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    digest text;
    imported boolean;
  BEGIN
    SELECT job.practice_session_digest::text, job.provenance = 'imported' INTO digest, imported
    FROM app.job job WHERE job.tenant_id = t AND job.id = j;
    IF NOT FOUND THEN RETURN false; END IF;
    IF digest IS NOT NULL THEN RETURN firm = 'practice:' || digest; END IF;
    RETURN imported AND app.current_firm_profile_key() IS NOT DISTINCT FROM firm AND app.v2_firm_owns_imported_job(t, j);
  EXCEPTION WHEN insufficient_privilege THEN
    -- No bound request (the nightly count): only a captured job can match, and this one has no digest.
    RETURN false;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_event_job_owned(uuid, text, uuid) FROM PUBLIC;

  -- The same rule on every row, whoever writes it: a row naming a job names that job's own firm.
  CREATE OR REPLACE FUNCTION app.v2_pilot_event_same_firm() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF NEW.job_id IS NOT NULL AND NOT app.v2_pilot_event_job_owned(NEW.tenant_id, NEW.firm_key, NEW.job_id) THEN
      RAISE EXCEPTION 'V2_PILOT_EVENT_OTHER_FIRM' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_event_same_firm() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_pilot_event_same_firm ON app.v2_pilot_event;
  CREATE TRIGGER v2_pilot_event_same_firm BEFORE INSERT ON app.v2_pilot_event
    FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_event_same_firm();

  -- The one writer. Returns true when a row was added. Off the pilot it returns false and touches nothing.
  CREATE OR REPLACE FUNCTION app.v2_pilot_event_write(t uuid, firm text, actor uuid, kind text, recorder text, j uuid,
    session text, draft integer)
  RETURNS boolean
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    added integer;
    first_job uuid;
    accepted timestamptz;
  BEGIN
    IF NOT app.v2_is_pilot() THEN RETURN false; END IF;
    IF t IS NULL OR firm IS NULL OR firm !~ '^practice:[a-f0-9]{64}$' THEN RETURN false; END IF;
    -- A job that is not this firm's is never counted, and never revealed: the answer is the same as a repeat.
    IF j IS NOT NULL AND NOT app.v2_pilot_event_job_owned(t, firm, j) THEN RETURN false; END IF;
    IF kind = 'job_opened' THEN
      -- Reopened means a later session than the one that started the job. Opening it in the starting session is
      -- not a reopen. A job with no recorded start (started before the pilot counted) is not counted either.
      IF NOT EXISTS (SELECT FROM app.v2_pilot_event e WHERE e.tenant_id = t AND e.firm_key = firm AND e.job_id = j
        AND e.event = 'job_started' AND e.session_ref IS DISTINCT FROM session) THEN
        RETURN false;
      END IF;
      kind := 'job_reopened';
    END IF;
    -- Outside review P2: two first jobs started at once could each count only their own start and both miss the second
    -- job. Starts for one firm take turns, so the second always sees the first once it has committed.
    IF kind = 'job_started' THEN
      PERFORM pg_advisory_xact_lock(hashtextextended('v2_pilot_event:' || t::text || ':' || firm, 0));
    END IF;
    INSERT INTO app.v2_pilot_event (tenant_id, firm_key, event, recorded_by, actor_membership_id, job_id, session_ref,
      draft_revision)
    VALUES (t, firm, kind, recorder, actor, j, session, draft)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS added = ROW_COUNT;
    IF added = 1 AND kind = 'job_started' AND (SELECT count(*) FROM app.v2_pilot_event e
      WHERE e.tenant_id = t AND e.firm_key = firm AND e.event = 'job_started') = 2 THEN
      -- The firm's second job: count the days since its first job's quote was accepted (none yet: no figure).
      SELECT e.job_id INTO first_job FROM app.v2_pilot_event e
      WHERE e.tenant_id = t AND e.firm_key = firm AND e.event = 'job_started' AND e.job_id <> j ORDER BY e.at LIMIT 1;
      SELECT min(a.accepted_at) INTO accepted FROM app.quote_acceptance a WHERE a.tenant_id = t AND a.job_id = first_job;
      INSERT INTO app.v2_pilot_event (tenant_id, firm_key, event, recorded_by, actor_membership_id, job_id, session_ref,
        days_since_first_acceptance)
      VALUES (t, firm, 'second_job_started', recorder, actor, j, session,
        CASE WHEN accepted IS NOT NULL THEN greatest(0, floor(extract(epoch FROM clock_timestamp() - accepted) / 86400))::integer END)
      ON CONFLICT DO NOTHING;
    END IF;
    RETURN added = 1;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_event_write(uuid, text, uuid, text, text, uuid, text, integer) FROM PUBLIC;

  -- Runtime's door. The builder's request names only what happened: 'job_started', 'job_opened' or 'help_needed', the
  -- job (help may name none) and the session reference. Tenant, firm and actor come from the bound request.
  CREATE OR REPLACE FUNCTION app.v2_pilot_record_event(kind text, j uuid, session text) RETURNS boolean
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    -- Off the pilot, nothing else is read: not the binding, not the job.
    IF NOT app.v2_is_pilot() THEN RETURN false; END IF;
    IF kind IS NULL OR kind NOT IN ('job_started', 'job_opened', 'help_needed') OR session IS NULL
      OR session !~ '^[a-f0-9]{64}$' OR (kind <> 'help_needed' AND j IS NULL) THEN
      RAISE EXCEPTION 'V2_PILOT_EVENT_INVALID' USING ERRCODE = '22023';
    END IF;
    RETURN app.v2_pilot_event_write((SELECT app.lp11_policy_tenant()), app.current_firm_profile_key(), app.current_actor(),
      kind, 'builder', j, session, NULL);
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_record_event(text, uuid, text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_record_event(text, uuid, text) TO jobguard_runtime;

  -- The nightly count runs with no bound request, so LP-11's tenant policies show it no job. It reads captured jobs and
  -- their review drafts only inside its own transaction, which it marks itself (as LP-11's purpose scopes do). Outside
  -- such a marked transaction the two policies below show nothing. The mark is not private: a session already holding
  -- the migration role could set it itself, so it adds nothing for that role and nothing for any other.
  CREATE OR REPLACE FUNCTION app.v2_pilot_nightly_open() RETURNS boolean
    LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT coalesce(current_setting('app.v2_pilot_nightly', true), '') = pg_current_xact_id_if_assigned()::text
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_nightly_open() FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_nightly_open() TO jobguard_migration;
  DROP POLICY IF EXISTS v2_pilot_nightly_job ON app.job;
  CREATE POLICY v2_pilot_nightly_job ON app.job FOR SELECT TO jobguard_migration
    USING (practice_session_digest IS NOT NULL AND app.v2_pilot_nightly_open());
  DROP POLICY IF EXISTS v2_pilot_nightly_review ON app.proposal_review;
  CREATE POLICY v2_pilot_nightly_review ON app.proposal_review FOR SELECT TO jobguard_migration
    USING (state = 'reviewing' AND app.v2_pilot_nightly_open());

  -- The operator's nightly count: a quote draft (a review still being checked) with no save for 7 days is abandoned.
  -- Keyed by the draft's revision, so a re-run adds nothing, and a draft saved again and left again counts again.
  CREATE OR REPLACE FUNCTION app.v2_pilot_mark_abandoned_quotes() RETURNS integer
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    draft record;
    added integer := 0;
  BEGIN
    IF NOT app.v2_is_pilot() THEN RETURN 0; END IF;
    PERFORM set_config('app.v2_pilot_nightly', pg_current_xact_id()::text, true);
    FOR draft IN
      SELECT r.tenant_id, r.job_id, r.revision, j.practice_session_digest::text AS digest
      FROM app.proposal_review r
      JOIN app.job j ON j.tenant_id = r.tenant_id AND j.id = r.job_id
      WHERE r.state = 'reviewing' AND r.updated_at < clock_timestamp() - interval '7 days'
        AND j.practice_session_digest IS NOT NULL AND j.status IN ('draft', 'quoting')
      ORDER BY r.tenant_id, r.job_id
    LOOP
      IF app.v2_pilot_event_write(draft.tenant_id, 'practice:' || draft.digest, NULL, 'quote_abandoned', 'nightly',
        draft.job_id, NULL, draft.revision) THEN
        added := added + 1;
      END IF;
    END LOOP;
    PERFORM set_config('app.v2_pilot_nightly', '', true);
    RETURN added;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_mark_abandoned_quotes() FROM PUBLIC;

  -- The operator's assist note for a firm (its pilot firm id, as the invite tool prints it): help is counted against the
  -- firm's latest session, the one being helped. Returns false when the firm has no session yet or it is already counted.
  CREATE OR REPLACE FUNCTION app.v2_pilot_record_assist(pilot_firm uuid) RETURNS boolean
    LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    latest record;
  BEGIN
    IF NOT app.v2_is_pilot() THEN RETURN false; END IF;
    SELECT e.tenant_id, e.firm_key, e.session_ref INTO latest
    FROM app.v2_pilot_event e
    WHERE e.session_ref IS NOT NULL AND e.firm_key IN (
      SELECT 'practice:' || c.owner_digest FROM control_plane.identity_practice_credential c
      WHERE c.identity_tenant_id = pilot_firm)
    ORDER BY e.at DESC LIMIT 1;
    IF NOT FOUND THEN RETURN false; END IF;
    RETURN app.v2_pilot_event_write(latest.tenant_id, latest.firm_key, NULL, 'help_needed', 'operator', NULL,
      latest.session_ref, NULL);
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_record_assist(uuid) FROM PUBLIC;
END
$v2$;
COMMIT;
