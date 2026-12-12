-- Q151 / V2-DF-6a. A builder brings their existing customers in from a pasted list or CSV file. Each confirmed row
-- becomes an ordinary customer (customer.v1) and, when it has an address, an ordinary site (site.v1), written by the
-- same tables Q140 DF-9 reuses by id. This relation records which firm imported them, so a customer with no job yet
-- is the importing firm's, and only that firm's, to see and pick.
--
-- 2106's app.v2_party_hidden hides a party no visible job reaches. It is redefined with one arm added first: a party
-- the current firm imported is visible to it. Everything else is 2106's body unchanged. 2106's
-- app.v2_audit_event_firm (as 2184 left it) gains one subject, 'imported_party', resolved by this relation's firm_key.
-- The bootstrap runs this after 2184 and 2223.
-- Main: no-op. Tests: "Q151" in tools/v2/seed.integration.test.mjs and FL-DF6A.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  CREATE TABLE IF NOT EXISTS app.v2_imported_party (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    -- A digest of the row's name, place, email and phone as read: the same row imported again adds nothing.
    row_key char(64) NOT NULL CHECK (row_key ~ '^[0-9a-f]{64}$'),
    customer_id uuid NOT NULL,
    site_id uuid,
    import_id uuid NOT NULL,
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, firm_key, row_key),
    UNIQUE (tenant_id, customer_id),
    UNIQUE (tenant_id, site_id),
    FOREIGN KEY (tenant_id, customer_id) REFERENCES app.customer (tenant_id, id),
    FOREIGN KEY (tenant_id, site_id) REFERENCES app.site (tenant_id, id)
  );
  ALTER TABLE app.v2_imported_party ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_imported_party FORCE ROW LEVEL SECURITY;
  -- V2 practice firms share one backing tenant, so isolate by firm as well as tenant (2027's firm-keyed shape).
  DROP POLICY IF EXISTS v2_imported_party_runtime ON app.v2_imported_party;
  CREATE POLICY v2_imported_party_runtime ON app.v2_imported_party TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  -- The party rule and audit firm resolver below are definers owned by jobguard_migration, and FORCE RLS applies to the
  -- owner too: let them read the bound tenant's rows. Each checks the firm itself (the party rule against the current
  -- firm, the resolver by returning firm_key for 2106's comparison).
  DROP POLICY IF EXISTS v2_imported_party_resolver ON app.v2_imported_party;
  CREATE POLICY v2_imported_party_resolver ON app.v2_imported_party FOR SELECT TO jobguard_migration
    USING (tenant_id = (SELECT app.lp11_policy_tenant()));
  REVOKE ALL ON app.v2_imported_party FROM PUBLIC, jobguard_identity, jobguard_worker, jobguard_shadow, jobguard_infrastructure;
  GRANT SELECT, INSERT ON app.v2_imported_party TO jobguard_runtime;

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

  -- The firm that owns a firm-owned event's record, or NULL. 2106's arms and 2184's inbound_mail, unchanged, plus the
  -- import's own event.
  CREATE OR REPLACE FUNCTION app.v2_audit_event_firm(t uuid, st text, sr text)
  RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN
    RETURN CASE st
      WHEN 'firm_profile' THEN (SELECT x.company_key FROM app.firm_profile x WHERE x.tenant_id = t AND x.company_key = sr)
      WHEN 'crew_contact' THEN (SELECT min(x.firm_key) FROM app.v2_crew_contact x WHERE x.tenant_id = t AND x.crew_id::text = sr)
      WHEN 'price_book_rate' THEN (SELECT min(x.firm_key) FROM app.v2_price_book_rate x WHERE x.tenant_id = t AND x.rate_id::text = sr)
      WHEN 'audit-export' THEN (SELECT x.v2_firm_key FROM app.audit_export x WHERE x.tenant_id = t AND x.id::text = sr)
      WHEN 'inbound_mail' THEN coalesce(
        (SELECT x.firm_key FROM app.v2_inbound_item x WHERE x.tenant_id = t AND x.id::text = sr),
        -- A command id is the client's and unique only per firm, so it resolves only when one firm used it.
        (SELECT CASE WHEN count(DISTINCT x.firm_key) = 1 THEN min(x.firm_key) END
          FROM app.v2_inbound_command x WHERE x.tenant_id = t AND x.command_id::text = sr))
      WHEN 'imported_party' THEN (SELECT x.firm_key FROM app.v2_imported_party x WHERE x.tenant_id = t AND x.customer_id::text = sr)
    END;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_audit_event_firm(uuid, text, text) FROM PUBLIC;
END
$v2$;
COMMIT;
