BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;
  -- V2-DF-12 (Ben, 8 Dec 2026): a job's records and the builder's saved spoken words are kept for 6 years
  -- after the job ends, 12 when the contract was signed as a deed, and then deleted. This migration records
  -- the deed choice and lets the saved words be erased once that time is over. Deleting the job's other
  -- records is a later piece.

  -- The builder's answer to "was the contract signed as a deed?". Append-only; the latest answer counts.
  CREATE TABLE IF NOT EXISTS app.v2_job_keeping (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    command_id uuid NOT NULL,
    request_digest char(64) NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
    contract_form text NOT NULL CHECK (contract_form IN ('simple', 'deed')),
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    sequence bigint GENERATED ALWAYS AS IDENTITY,
    -- Command ids are unique per tenant, so one id reused on another job is a conflict.
    PRIMARY KEY (tenant_id, command_id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id)
  );
  CREATE INDEX IF NOT EXISTS v2_job_keeping_job_idx ON app.v2_job_keeping (tenant_id, job_id, sequence);

  -- One row per saved-words source erased, stamped with the end date and keep period it was checked against.
  CREATE TABLE IF NOT EXISTS app.v2_saved_words_erasure (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    source_id uuid NOT NULL,
    command_id uuid NOT NULL,
    request_digest char(64) NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
    actor_membership_id uuid NOT NULL,
    job_ended_at timestamptz NOT NULL,
    contract_form text NOT NULL CHECK (contract_form IN ('simple', 'deed')),
    keep_until date NOT NULL,
    erased_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, source_id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id),
    FOREIGN KEY (tenant_id, source_id) REFERENCES app.capture_source (tenant_id, id)
  );
  CREATE INDEX IF NOT EXISTS v2_saved_words_erasure_command_idx ON app.v2_saved_words_erasure (tenant_id, command_id);
  CREATE INDEX IF NOT EXISTS v2_saved_words_erasure_job_idx ON app.v2_saved_words_erasure (tenant_id, job_id);

  -- When the job ended, and the contract form its keep period uses. One rule for the status read and the erase check.
  -- Ended: the latest finish, close, cancelled finish, resume or reopen is a finish on site or a close (a normally
  -- finished job has no close event). A cancelled finish (new site work after finishing), a resume or a reopen
  -- restarts the job. The end date is the server time of the job's latest work event of any kind, so later activity
  -- only moves it later. Form: answers given before the job first ended can correct each other (the latest counts),
  -- but a deed answer given after any end stays, even through a reopen and a later "simple" answer.
  -- Runs as the caller, so it reads only what the firm can see.
  CREATE OR REPLACE FUNCTION app.v2_job_keeping_terms(t uuid, j uuid, OUT ended_at timestamptz, OUT contract_form text,
    OUT answered boolean)
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  AS $fn$
    WITH life AS (
      SELECT e.kind FROM app.job_work_state_event e
      WHERE (e.tenant_id, e.job_id) = (t, j) AND e.kind IN ('finished_on_site', 'finished_cancelled', 'closed', 'reopened', 'resumed')
      ORDER BY e.sequence DESC LIMIT 1
    ), ended AS (
      SELECT CASE WHEN (SELECT kind FROM life) IN ('finished_on_site', 'closed')
          THEN (SELECT max(e.recorded_at) FROM app.job_work_state_event e WHERE (e.tenant_id, e.job_id) = (t, j)) END AS at,
        (SELECT min(e.recorded_at) FROM app.job_work_state_event e
          WHERE (e.tenant_id, e.job_id) = (t, j) AND e.kind IN ('finished_on_site', 'closed')) AS first_end
    )
    SELECT ended.at,
      CASE WHEN (ended.first_end IS NOT NULL AND EXISTS (SELECT FROM app.v2_job_keeping k
            WHERE (k.tenant_id, k.job_id) = (t, j) AND k.contract_form = 'deed' AND k.recorded_at > ended.first_end))
        OR (SELECT k.contract_form FROM app.v2_job_keeping k
            WHERE (k.tenant_id, k.job_id) = (t, j) AND (ended.first_end IS NULL OR k.recorded_at <= ended.first_end)
            ORDER BY k.sequence DESC LIMIT 1) = 'deed'
        THEN 'deed' ELSE 'simple' END,
      EXISTS (SELECT FROM app.v2_job_keeping k WHERE (k.tenant_id, k.job_id) = (t, j))
    FROM ended
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_job_keeping_terms(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_job_keeping_terms(uuid, uuid) TO jobguard_runtime;

  -- Whether any other job, of any firm, quotes from this source. Definer, so it sees every firm's proposals (a
  -- source two firms claim predates 2106's one-firm trigger); it reads only and returns a yes or no.
  CREATE OR REPLACE FUNCTION app.v2_saved_words_source_shared(t uuid, s uuid, j uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN RETURN (EXISTS (SELECT 1 FROM app.job_record_proposal p
    WHERE p.tenant_id = t AND p.source_id = s AND p.job_id <> j)); END $fn$;
  REVOKE ALL ON FUNCTION app.v2_saved_words_source_shared(uuid, uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_saved_words_source_shared(uuid, uuid, uuid) TO jobguard_runtime;

  -- Runtime may only ask to erase when the keep period is over. The check runs as the caller, so it reads
  -- only what the firm can see, and it sets the dates itself; the caller's values for them are ignored.
  CREATE OR REPLACE FUNCTION app.v2_saved_words_erasure_check()
  RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    terms record;
    until date;
  BEGIN
    -- The same lock the deed answer takes, so the form can't change under this check.
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text || ':keeping:' || NEW.job_id::text, 2215));
    IF NOT EXISTS (SELECT FROM app.job_record_proposal p
        WHERE (p.tenant_id, p.job_id, p.source_id) = (NEW.tenant_id, NEW.job_id, NEW.source_id)) THEN
      RAISE EXCEPTION 'KEEPING_SOURCE_NOT_ON_JOB' USING ERRCODE = '22023';
    END IF;
    -- A source another job (of this firm or any other) also quotes from is kept until that job's records go too.
    IF app.v2_saved_words_source_shared(NEW.tenant_id, NEW.source_id, NEW.job_id) THEN
      RAISE EXCEPTION 'KEEPING_SOURCE_SHARED' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO terms FROM app.v2_job_keeping_terms(NEW.tenant_id, NEW.job_id);
    IF terms.ended_at IS NULL THEN
      RAISE EXCEPTION 'KEEPING_JOB_NOT_ENDED' USING ERRCODE = '22023';
    END IF;
    -- The server's own time, in London, so a backdated fact can't shorten the keep period.
    until := ((terms.ended_at AT TIME ZONE 'Europe/London')::date
      + make_interval(years => CASE terms.contract_form WHEN 'deed' THEN 12 ELSE 6 END))::date;
    IF (clock_timestamp() AT TIME ZONE 'Europe/London')::date < until THEN
      RAISE EXCEPTION 'KEEPING_PERIOD_NOT_OVER' USING ERRCODE = '22023';
    END IF;
    NEW.job_ended_at := terms.ended_at;
    NEW.contract_form := terms.contract_form;
    NEW.keep_until := until;
    NEW.erased_at := clock_timestamp();
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_saved_words_erasure_check() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_saved_words_erasure_check ON app.v2_saved_words_erasure;
  CREATE TRIGGER v2_saved_words_erasure_check BEFORE INSERT ON app.v2_saved_words_erasure
    FOR EACH ROW EXECUTE FUNCTION app.v2_saved_words_erasure_check();

  -- The erasure itself: the saved words and their raw copy are blanked. The hash, kind and dates stay, so the
  -- record still shows that words were saved and which ones (by hash), without the words. Definer, because
  -- runtime has no UPDATE on capture_source; it runs only after the check above has passed for this row.
  CREATE OR REPLACE FUNCTION app.v2_saved_words_erase()
  RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    caller_tenant text := current_setting('app.tenant_id', true);
    changed integer;
  BEGIN
    PERFORM set_config('app.tenant_id', NEW.tenant_id::text, true);
    PERFORM set_config('app.v2_erasing_source', NEW.tenant_id::text || ':' || NEW.source_id::text, true);
    UPDATE app.capture_source SET content_text = '', content_bytes = '\x'::bytea,
        acquisition_metadata = acquisition_metadata - 'rawFinalText'
      WHERE (tenant_id, id) = (NEW.tenant_id, NEW.source_id);
    GET DIAGNOSTICS changed = ROW_COUNT;
    PERFORM set_config('app.v2_erasing_source', '', true);
    PERFORM set_config('app.tenant_id', coalesce(caller_tenant, ''), true);
    IF changed <> 1 THEN
      RAISE EXCEPTION 'KEEPING_SOURCE_NOT_FOUND' USING ERRCODE = '22023';
    END IF;
    RETURN NULL;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_saved_words_erase() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_saved_words_erase ON app.v2_saved_words_erasure;
  CREATE TRIGGER v2_saved_words_erase AFTER INSERT ON app.v2_saved_words_erasure
    FOR EACH ROW EXECUTE FUNCTION app.v2_saved_words_erase();

  -- capture_source stays immutable (0007), except for that one blanking, made by the erase routine above for
  -- the source it names. Runtime has no UPDATE grant, so the setting alone lets runtime change nothing.
  CREATE OR REPLACE FUNCTION app.v2_capture_source_guard()
  RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
  AS $fn$
  BEGIN
    IF TG_OP = 'UPDATE' AND current_user = 'jobguard_migration'
      AND coalesce(current_setting('app.v2_erasing_source', true), '') = OLD.tenant_id::text || ':' || OLD.id::text
      AND NEW.content_text = '' AND NEW.content_bytes = '\x'::bytea
      AND NEW.acquisition_metadata IS NOT DISTINCT FROM (OLD.acquisition_metadata - 'rawFinalText')
      AND to_jsonb(NEW) - ARRAY['content_text', 'content_bytes', 'acquisition_metadata']
        = to_jsonb(OLD) - ARRAY['content_text', 'content_bytes', 'acquisition_metadata'] THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'capture sources and proposals are immutable' USING ERRCODE = '55000';
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_capture_source_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS capture_source_immutable ON app.capture_source;
  CREATE TRIGGER capture_source_immutable BEFORE UPDATE OR DELETE ON app.capture_source
    FOR EACH ROW EXECUTE FUNCTION app.v2_capture_source_guard();

  ALTER TABLE app.v2_job_keeping ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_job_keeping FORCE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_saved_words_erasure ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_saved_words_erasure FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_job_keeping_runtime ON app.v2_job_keeping;
  CREATE POLICY v2_job_keeping_runtime ON app.v2_job_keeping TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_job_keeping.tenant_id, v2_job_keeping.job_id)));
  DROP POLICY IF EXISTS v2_saved_words_erasure_runtime ON app.v2_saved_words_erasure;
  CREATE POLICY v2_saved_words_erasure_runtime ON app.v2_saved_words_erasure TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_saved_words_erasure.tenant_id, v2_saved_words_erasure.job_id)));
  -- FL-1 rule: restrictive firm locks, so runtime only sees and writes rows on jobs the firm can see.
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_job_keeping;
  CREATE POLICY v2_practice_firm ON app.v2_job_keeping AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_job_keeping.tenant_id, v2_job_keeping.job_id)));
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_saved_words_erasure;
  CREATE POLICY v2_practice_firm ON app.v2_saved_words_erasure AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j
      WHERE (j.tenant_id, j.id) = (v2_saved_words_erasure.tenant_id, v2_saved_words_erasure.job_id)));
  REVOKE ALL ON app.v2_job_keeping FROM PUBLIC;
  REVOKE ALL ON app.v2_saved_words_erasure FROM PUBLIC;
  GRANT SELECT, INSERT ON app.v2_job_keeping TO jobguard_runtime;
  GRANT SELECT, INSERT ON app.v2_saved_words_erasure TO jobguard_runtime;
END
$v2$;
COMMIT;
