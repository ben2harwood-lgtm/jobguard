-- Pilot speed (migration 2378). The rule that hides another firm's customers and sites (app.v2_party_hidden, last set
-- by 2303) looked for the job a party was created on by reading the payload of audit events. Row security keeps a
-- payload test out of an index, so each customer on screen read every firm's party events: 0.7 s each with 20,000
-- other jobs, over a minute for the jobs list. The same facts, which job each party was created or revised on, are now
-- also kept by id in app.v2_party_job, written with the event itself, and the rule reads them there.
-- Same answers: the rule's other arms, and its firm check, are 2303's unchanged. Nobody but the rule's owner can read
-- or write the new relation.
-- v2-after: 2106_v2_job_firm_owned_import, 2303_v2_imported_party, 2321_v2_imported_party_record
-- Main: no-op. Tests: "Party speed" in tools/v2/seed.integration.test.mjs.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR to_regclass('app.v2_imported_party') IS NULL THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  CREATE TABLE IF NOT EXISTS app.v2_party_job (
    tenant_id uuid NOT NULL,
    party_kind text NOT NULL CHECK (party_kind IN ('customer', 'site')),
    party_id uuid NOT NULL,
    job_id uuid NOT NULL,
    PRIMARY KEY (tenant_id, party_kind, party_id, job_id)
  );
  -- No policy and no grant: only jobguard_migration, which owns it and the two routines below, reaches a row.
  ALTER TABLE app.v2_party_job ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON app.v2_party_job FROM PUBLIC, jobguard_runtime, jobguard_identity, jobguard_worker, jobguard_shadow, jobguard_infrastructure;

  CREATE OR REPLACE FUNCTION app.v2_note_party_job()
  RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    party text := NEW.payload -> 'references' ->> 'identityId';
  BEGIN
    IF NEW.subject_type = 'job' AND pg_input_is_valid(NEW.subject_ref, 'uuid') AND pg_input_is_valid(party, 'uuid') THEN
      INSERT INTO app.v2_party_job (tenant_id, party_kind, party_id, job_id)
      VALUES (NEW.tenant_id, CASE WHEN NEW.event_type = 'job.parties.create_site' THEN 'site' ELSE 'customer' END, party::uuid, NEW.subject_ref::uuid)
      ON CONFLICT DO NOTHING;
    END IF;
    RETURN NULL;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_note_party_job() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_note_party_job ON app.audit_event;
  CREATE TRIGGER v2_note_party_job AFTER INSERT ON app.audit_event FOR EACH ROW
    WHEN (NEW.event_type IN ('job.parties.create_customer', 'job.parties.revise_customer', 'job.parties.create_site'))
    EXECUTE FUNCTION app.v2_note_party_job();

  -- The other way round, for a firm's own list of customers and sites: the party events of its own jobs.
  CREATE INDEX IF NOT EXISTS v2_audit_party_job ON app.audit_event (tenant_id, subject_ref)
    WHERE event_type IN ('job.parties.create_customer', 'job.parties.revise_customer', 'job.parties.create_site');

  -- A job brought in part-way belongs to the firm that owns the job it came from: from that job to what was imported from it.
  CREATE INDEX IF NOT EXISTS v2_import_source ON app.job_import_v3 (tenant_id, source_job_id);

  -- The events already written. The migration role reads audit events only inside a request, so this is the installer's own read.
  RESET ROLE;
  IF row_security_active('app.audit_event') THEN
    RAISE EXCEPTION '2378 must be installed by a role that reads every audit event';
  END IF;
  INSERT INTO app.v2_party_job (tenant_id, party_kind, party_id, job_id)
  SELECT DISTINCT e.tenant_id, CASE WHEN e.event_type = 'job.parties.create_site' THEN 'site' ELSE 'customer' END,
    (e.payload -> 'references' ->> 'identityId')::uuid, e.subject_ref::uuid
  FROM app.audit_event e
  WHERE e.event_type IN ('job.parties.create_customer', 'job.parties.revise_customer', 'job.parties.create_site')
    AND e.subject_type = 'job' AND pg_input_is_valid(e.subject_ref, 'uuid')
    AND pg_input_is_valid(e.payload -> 'references' ->> 'identityId', 'uuid')
  ON CONFLICT DO NOTHING;
  SET LOCAL ROLE jobguard_migration;

  -- 2303's body with its audit arm reading app.v2_party_job instead; every other line is unchanged.
  CREATE OR REPLACE FUNCTION app.v2_party_hidden(t uuid, kind text, party uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    jobs uuid[];
    firm text;
  BEGIN
    -- Q151: a customer or site the current firm imported is its own, job or no job.
    IF EXISTS (SELECT 1 FROM app.v2_imported_party i WHERE i.tenant_id = t
        AND i.firm_key = app.current_firm_profile_key()
        AND CASE kind WHEN 'customer' THEN i.customer_id = party WHEN 'site' THEN i.site_id = party ELSE false END) THEN
      RETURN false;
    END IF;
    SELECT array_agg(DISTINCT j.id) INTO jobs FROM (
      SELECT b.job_id AS id FROM app.job_party_binding b WHERE kind = 'customer' AND b.tenant_id = t AND b.customer_id = party
      UNION SELECT b.job_id FROM app.job_party_binding b WHERE kind = 'customer' AND b.tenant_id = t AND b.paying_party_id = party
      UNION SELECT b.job_id FROM app.job_party_binding b WHERE kind = 'site' AND b.tenant_id = t AND b.site_id = party
      UNION SELECT p.job_id FROM app.v2_party_job p WHERE p.tenant_id = t AND p.party_kind = kind AND p.party_id = party) j;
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

  -- 2106's rule for the receipt of an import, finding its job by id. It compared the id as text, which no index holds, so
  -- meeting one such receipt ran the firm lock on every firm's jobs. An id here is always written in this lower-case form.
  ALTER POLICY v2_practice_import_receipt ON app.command_receipt
    USING (tenant_id <> '11111111-1111-4111-8111-111111111111'::uuid
      OR NOT (semantic_key LIKE 'import:%' OR semantic_key LIKE 'import-v3:%')
      OR (semantic_key LIKE 'import-v3:%' AND result IS NULL)
      OR EXISTS (SELECT FROM (SELECT coalesce(command_receipt.result->>'jobId',
            CASE WHEN command_receipt.semantic_key LIKE 'import:%' THEN substr(command_receipt.semantic_key, 8) END) AS id) named
          JOIN app.job j ON j.tenant_id = command_receipt.tenant_id
            AND j.id = CASE WHEN named.id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN named.id::uuid END));
END
$v2$;
COMMIT;
