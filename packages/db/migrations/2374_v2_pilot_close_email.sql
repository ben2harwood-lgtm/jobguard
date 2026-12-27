-- HO-SEND (RED, V2 pilot only). Ben, 22 Dec 2026 20:11 UTC: "Pilot builders can email customers the handover link and
-- aftercare offer themselves." Each email goes only on the builder's own tap, once.
-- app.v2_pilot_close_email is the claim: one row per handover release (and, after 2375, per aftercare offer), written in
-- the SAME transaction as the release, BEFORE anything is emailed. So a retry, a double tap or a crash can never email
-- twice: a second email needs a new release, and while one version's email went (or is going) its new releases claim
-- nothing. app.v2_pilot_close_email_outcome records what the provider said, once. The claim guard runs as the writer;
-- the outcome guard is a definer that only reads the deployment marker.
-- Both are insert-only, job-bound like 2296 (app.job carries the practice-firm policy) and refused outside the pilot
-- database. No email address is stored here, only its sha256; the release row already holds the address.
-- v2-after: 2296_v2_handover_release
BEGIN;

DO $v2$
BEGIN
  -- The database name first, on its own: a database without app.job never reaches the policy lookup.
  IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
  IF to_regclass('app.job') IS NULL OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = to_regclass('app.job') AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_handover_release') IS NULL OR to_regprocedure('app.v2_is_pilot()') IS NULL THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE TABLE IF NOT EXISTS app.v2_pilot_close_email (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('handover_link', 'aftercare_offer')),
    -- handover_link: the v2_handover_release id. aftercare_offer (2375): the offer's command id.
    subject_id uuid NOT NULL,
    recipient_sha256 char(64) NOT NULL CHECK (recipient_sha256 ~ '^[0-9a-f]{64}$'),
    claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, job_id, id),
    UNIQUE (tenant_id, kind, subject_id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id)
  );
  CREATE TABLE IF NOT EXISTS app.v2_pilot_close_email_outcome (
    tenant_id uuid NOT NULL,
    job_id uuid NOT NULL,
    email_id uuid NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('sent', 'not_confirmed')),
    -- 'sent': the provider's reference; 'not_confirmed': a short code (BREVO_503, BREVO_NO_ANSWER ...). Never message text.
    detail varchar(120) NOT NULL CHECK (detail ~ '^[A-Za-z0-9_:.@/+-]{1,120}$'),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, job_id, email_id),
    FOREIGN KEY (tenant_id, job_id, email_id) REFERENCES app.v2_pilot_close_email (tenant_id, job_id, id)
  );

  -- Pilot database only, and only for a release on this job sent to this recipient. It runs as the writer (not a
  -- definer): the release table's FORCE row security would hide every row from this function's owner, and as the
  -- writer it sees a release only through 2296's own firm policies, so another firm's release is never matched.
  -- The writer may call app.v2_is_pilot() (2273). A trigger function needs no EXECUTE grant to fire.
  CREATE OR REPLACE FUNCTION app.v2_pilot_close_email_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF NOT app.v2_is_pilot() THEN
      RAISE EXCEPTION 'V2_PILOT_CLOSE_EMAIL_PILOT_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.kind <> 'handover_link' OR NOT EXISTS (SELECT FROM app.v2_handover_release r
        WHERE (r.tenant_id, r.job_id, r.id) = (NEW.tenant_id, NEW.job_id, NEW.subject_id)
          AND encode(sha256(convert_to(r.recipient_email, 'UTF8')), 'hex') = NEW.recipient_sha256
          AND lower(btrim(r.recipient_email)) !~ '\.invalid$') THEN
      RAISE EXCEPTION 'V2_PILOT_CLOSE_EMAIL_REFUSED' USING ERRCODE = '42501';
    END IF;
    -- One email per version: while an earlier link for the same version is live and its email went (or was claimed under
    -- 10 minutes ago with no answer yet), and no newer pack has been released since, a new one is refused. A "not
    -- confirmed" email, or a claim left with no answer for 10 minutes (the sender stopped mid-send), allows a new one.
    PERFORM pg_advisory_xact_lock(hashtextextended('v2-handover-email:' || NEW.tenant_id::text || ':' || NEW.job_id::text, 0));
    IF EXISTS (SELECT FROM app.v2_pilot_close_email c
        JOIN app.v2_handover_release r0 ON (r0.tenant_id, r0.job_id, r0.id) = (c.tenant_id, c.job_id, c.subject_id)
        JOIN app.v2_handover_release r1 ON (r1.tenant_id, r1.job_id, r1.id) = (NEW.tenant_id, NEW.job_id, NEW.subject_id)
        WHERE c.kind = 'handover_link' AND (c.tenant_id, c.job_id) = (NEW.tenant_id, NEW.job_id) AND r0.version = r1.version
          AND r0.id <> r1.id AND r0.expires_at > clock_timestamp()
          -- A corrected customer email is a different email: only a link that went to the same address holds the version.
          AND lower(btrim(r0.recipient_email)) = lower(btrim(r1.recipient_email))
          AND (EXISTS (SELECT FROM app.v2_pilot_close_email_outcome o
              WHERE (o.tenant_id, o.job_id, o.email_id) = (c.tenant_id, c.job_id, c.id) AND o.outcome = 'sent')
            OR (NOT EXISTS (SELECT FROM app.v2_pilot_close_email_outcome o WHERE (o.tenant_id, o.job_id, o.email_id) = (c.tenant_id, c.job_id, c.id))
              AND c.claimed_at > clock_timestamp() - interval '10 minutes'))
          AND NOT EXISTS (SELECT FROM app.v2_handover_release n WHERE (n.tenant_id, n.job_id) = (r0.tenant_id, r0.job_id)
            AND n.id <> r1.id AND (n.released_at, n.id) > (r0.released_at, r0.id))) THEN
      RAISE EXCEPTION 'V2_PILOT_CLOSE_EMAIL_ALREADY_SENT' USING ERRCODE = '23505';
    END IF;
    RETURN NEW;
  END
  $fn$;
  ALTER FUNCTION app.v2_pilot_close_email_guard() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_pilot_close_email_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_pilot_close_email_guard ON app.v2_pilot_close_email;
  CREATE TRIGGER v2_pilot_close_email_guard BEFORE INSERT ON app.v2_pilot_close_email
    FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_close_email_guard();

  CREATE OR REPLACE FUNCTION app.v2_pilot_close_email_outcome_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF NOT app.v2_is_pilot() THEN
      RAISE EXCEPTION 'V2_PILOT_CLOSE_EMAIL_PILOT_ONLY' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $fn$;
  ALTER FUNCTION app.v2_pilot_close_email_outcome_guard() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_pilot_close_email_outcome_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_pilot_close_email_outcome_guard ON app.v2_pilot_close_email_outcome;
  CREATE TRIGGER v2_pilot_close_email_outcome_guard BEFORE INSERT ON app.v2_pilot_close_email_outcome
    FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_close_email_outcome_guard();

  ALTER TABLE app.v2_pilot_close_email ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_pilot_close_email FORCE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_pilot_close_email_outcome ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_pilot_close_email_outcome FORCE ROW LEVEL SECURITY;
  -- app.job carries the practice-firm policy, so the job EXISTS also confines the firm.
  DROP POLICY IF EXISTS v2_pilot_close_email_runtime ON app.v2_pilot_close_email;
  CREATE POLICY v2_pilot_close_email_runtime ON app.v2_pilot_close_email TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_pilot_close_email.tenant_id, v2_pilot_close_email.job_id)))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_pilot_close_email.tenant_id, v2_pilot_close_email.job_id)));
  DROP POLICY IF EXISTS v2_pilot_close_email_outcome_runtime ON app.v2_pilot_close_email_outcome;
  CREATE POLICY v2_pilot_close_email_outcome_runtime ON app.v2_pilot_close_email_outcome TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_pilot_close_email_outcome.tenant_id, v2_pilot_close_email_outcome.job_id)))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND EXISTS (
      SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_pilot_close_email_outcome.tenant_id, v2_pilot_close_email_outcome.job_id)));
  -- FL: the same restrictive firm lock as every V2 table.
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_pilot_close_email;
  CREATE POLICY v2_practice_firm ON app.v2_pilot_close_email AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_pilot_close_email.tenant_id, v2_pilot_close_email.job_id)))
    WITH CHECK (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_pilot_close_email.tenant_id, v2_pilot_close_email.job_id)));
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_pilot_close_email_outcome;
  CREATE POLICY v2_practice_firm ON app.v2_pilot_close_email_outcome AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_pilot_close_email_outcome.tenant_id, v2_pilot_close_email_outcome.job_id)))
    WITH CHECK (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_pilot_close_email_outcome.tenant_id, v2_pilot_close_email_outcome.job_id)));
  REVOKE ALL ON app.v2_pilot_close_email, app.v2_pilot_close_email_outcome
    FROM PUBLIC, jobguard_runtime, jobguard_identity, jobguard_worker, jobguard_shadow, jobguard_infrastructure;
  GRANT SELECT, INSERT ON app.v2_pilot_close_email, app.v2_pilot_close_email_outcome TO jobguard_runtime;
  DROP TRIGGER IF EXISTS v2_pilot_close_email_immutable ON app.v2_pilot_close_email;
  CREATE TRIGGER v2_pilot_close_email_immutable BEFORE UPDATE OR DELETE ON app.v2_pilot_close_email
    FOR EACH ROW EXECUTE FUNCTION app.reject_immutable_authorization_record();
  DROP TRIGGER IF EXISTS v2_pilot_close_email_outcome_immutable ON app.v2_pilot_close_email_outcome;
  CREATE TRIGGER v2_pilot_close_email_outcome_immutable BEFORE UPDATE OR DELETE ON app.v2_pilot_close_email_outcome
    FOR EACH ROW EXECUTE FUNCTION app.reject_immutable_authorization_record();
END
$v2$;
COMMIT;
