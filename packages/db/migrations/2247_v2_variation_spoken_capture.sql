-- Q144 DF-13 (V2 database only): the words a builder says for an extra are kept as that extra's source, the same way a
-- spoken quote's are. Ultimate's "Add extra work" (job-variations.tsx) now offers the quote's on-device dictation. The
-- words go into an ordinary app.capture_source row of kind 'browser_local_transcript', which brings its no-audio rules
-- (audio_byte_length = 0, acquisition metadata, 0022) and DF-12's erase and export. app.v2_variation_capture links that
-- source to the extra. The extra itself is unchanged: app.variation keeps capture_kind 'text' and its typed or edited
-- description, so the shared variation table, final accounts, evidence packs and extra_origin's hash are not touched.
--
-- Firm lock: the link carries tenant_id + job_id and is visible only through a visible job (2106's chain), with
-- composite foreign keys to the extra and to the source. It is insert-only for runtime. A source belongs to one owner:
-- the link's source is UNIQUE, a source a quote proposal already claims can't be linked, and a linked source can't be
-- claimed by a proposal. 2106's capture_source policy and its two claim checks now also count the link, so a firm
-- reads an extra's words only through its own visible job, and a source linked from a job the firm can't see stays
-- hidden. Tests: "Q144" in tools/v2/seed.integration.test.mjs and tools/v2/firm-lock/FL-Q144.checks.mjs.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE TABLE IF NOT EXISTS app.v2_variation_capture (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    variation_id uuid NOT NULL,
    source_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, variation_id),
    UNIQUE (tenant_id, source_id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id),
    FOREIGN KEY (tenant_id, job_id, variation_id) REFERENCES app.variation (tenant_id, job_id, id),
    FOREIGN KEY (tenant_id, source_id) REFERENCES app.capture_source (tenant_id, id)
  );
  ALTER TABLE app.v2_variation_capture ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_variation_capture FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_variation_capture_runtime ON app.v2_variation_capture;
  CREATE POLICY v2_variation_capture_runtime ON app.v2_variation_capture TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_variation_capture.tenant_id, v2_variation_capture.job_id)
    ));
  -- Every Ultimate table carries the firm lock: a practice firm reads and links only its own jobs' extras.
  IF NOT EXISTS (SELECT FROM pg_policy
    WHERE polrelid = 'app.v2_variation_capture'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    CREATE POLICY v2_practice_firm ON app.v2_variation_capture AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) =
        (v2_variation_capture.tenant_id, v2_variation_capture.job_id)));
  END IF;
  -- The claim checks below are definers owned by jobguard_migration, and FORCE RLS applies to the owner too, so they
  -- read the links through this policy, scoped to the session's tenant (as 2106's checks read proposals through
  -- tenant_isolation). It reads only; no definer writes the link.
  DROP POLICY IF EXISTS v2_variation_capture_definer ON app.v2_variation_capture;
  CREATE POLICY v2_variation_capture_definer ON app.v2_variation_capture FOR SELECT TO jobguard_migration
    USING (tenant_id = (SELECT app.lp11_policy_tenant()));
  REVOKE ALL ON app.v2_variation_capture FROM PUBLIC;
  GRANT SELECT, INSERT ON app.v2_variation_capture TO jobguard_runtime;

  -- The link's source must be a spoken source, and no quote proposal may already claim it (definer: it sees every
  -- firm's proposals and reads only). Serialised per source with the proposal trigger below.
  CREATE OR REPLACE FUNCTION app.v2_variation_capture_owner()
  RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('v2-capture-source:' || NEW.tenant_id::text || ':' || NEW.source_id::text, 0));
    IF NOT EXISTS (SELECT 1 FROM app.capture_source s WHERE (s.tenant_id, s.id) = (NEW.tenant_id, NEW.source_id)
        AND s.kind = 'browser_local_transcript' AND s.audio_byte_length = 0) THEN
      RAISE EXCEPTION 'V2_VARIATION_CAPTURE_KIND' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM app.job_record_proposal p WHERE (p.tenant_id, p.source_id) = (NEW.tenant_id, NEW.source_id)) THEN
      RAISE EXCEPTION 'V2_CAPTURE_SOURCE_CLAIMED' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_variation_capture_owner() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_variation_capture_owner ON app.v2_variation_capture;
  CREATE TRIGGER v2_variation_capture_owner BEFORE INSERT ON app.v2_variation_capture
    FOR EACH ROW EXECUTE FUNCTION app.v2_variation_capture_owner();

  -- 2106's one-firm proposal trigger, unchanged, plus: a source an extra already keeps can't become a quote's source.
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
    IF EXISTS (SELECT 1 FROM app.v2_variation_capture c WHERE (c.tenant_id, c.source_id) = (NEW.tenant_id, NEW.source_id)) THEN
      RAISE EXCEPTION 'V2_CAPTURE_SOURCE_CLAIMED' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_capture_source_one_firm() FROM PUBLIC;

  -- 2106's claim checks, now counting an extra's link as a claim too.
  CREATE OR REPLACE FUNCTION app.v2_capture_source_claimed(t uuid, s uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN RETURN (EXISTS (SELECT 1 FROM app.job_record_proposal p WHERE p.tenant_id = t AND p.source_id = s)
    OR EXISTS (SELECT 1 FROM app.v2_variation_capture c WHERE c.tenant_id = t AND c.source_id = s)); END $fn$;
  REVOKE ALL ON FUNCTION app.v2_capture_source_claimed(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_capture_source_claimed(uuid, uuid) TO jobguard_runtime;
  CREATE OR REPLACE FUNCTION app.v2_capture_source_hidden_claim(t uuid, s uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN RETURN (EXISTS (SELECT 1 FROM app.job_record_proposal p WHERE p.tenant_id = t AND p.source_id = s
    AND app.v2_job_hidden(p.tenant_id, p.job_id::text))
    OR EXISTS (SELECT 1 FROM app.v2_variation_capture c WHERE c.tenant_id = t AND c.source_id = s
    AND app.v2_job_hidden(c.tenant_id, c.job_id::text))); END $fn$;
  REVOKE ALL ON FUNCTION app.v2_capture_source_hidden_claim(uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_capture_source_hidden_claim(uuid, uuid) TO jobguard_runtime;

  -- 2106's source policy: a source is read through the visible proposal or the visible extra that claims it.
  DROP POLICY IF EXISTS v2_practice_firm ON app.capture_source;
  CREATE POLICY v2_practice_firm ON app.capture_source AS RESTRICTIVE FOR SELECT TO jobguard_runtime
    USING ((tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid AND NOT app.v2_capture_source_claimed(tenant_id, id))
      OR ((EXISTS (SELECT FROM app.job_record_proposal p WHERE (p.tenant_id, p.source_id) = (capture_source.tenant_id, capture_source.id))
          OR EXISTS (SELECT FROM app.v2_variation_capture c WHERE (c.tenant_id, c.source_id) = (capture_source.tenant_id, capture_source.id)))
        AND NOT app.v2_capture_source_hidden_claim(tenant_id, id)));

  -- DF-12 (2238) keeps and erases a job's saved words by following its quote proposals. An extra's said words are
  -- that job's saved words too, so the erase check and the "quoted by another job" check also follow the link.
  -- Both bodies are 2238's, with only the link added.
  CREATE OR REPLACE FUNCTION app.v2_saved_words_source_shared(t uuid, s uuid, j uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN RETURN (EXISTS (SELECT 1 FROM app.job_record_proposal p
    WHERE p.tenant_id = t AND p.source_id = s AND p.job_id <> j)
    OR EXISTS (SELECT 1 FROM app.v2_variation_capture c
    WHERE c.tenant_id = t AND c.source_id = s AND c.job_id <> j)); END $fn$;
  REVOKE ALL ON FUNCTION app.v2_saved_words_source_shared(uuid, uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_saved_words_source_shared(uuid, uuid, uuid) TO jobguard_runtime;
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
        WHERE (p.tenant_id, p.job_id, p.source_id) = (NEW.tenant_id, NEW.job_id, NEW.source_id))
      AND NOT EXISTS (SELECT FROM app.v2_variation_capture c
        WHERE (c.tenant_id, c.job_id, c.source_id) = (NEW.tenant_id, NEW.job_id, NEW.source_id)) THEN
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
END
$v2$;
COMMIT;
