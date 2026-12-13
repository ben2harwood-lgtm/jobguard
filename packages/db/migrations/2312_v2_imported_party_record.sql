-- H1 IP-01 (desktop Codex 7671317926 on #1362). 2303 let the runtime role INSERT into app.v2_imported_party directly,
-- and its foreign keys check only the tenant, so a row could name a customer or site another firm reaches through its
-- own jobs; 2303's v2_party_hidden arm would then show that party's revisions to the importing firm. The import now
-- records ownership only through app.v2_record_imported_party, which claims a party only while nothing else reaches it
-- (no job binding, no job.parties event, no earlier import), and runtime loses INSERT on the table.
-- The bootstrap runs this after 2303; anything that re-runs 2303 (which grants INSERT again) must re-run this after it.
-- Main: no-op. Tests: "IP-01" in tools/v2/seed.integration.test.mjs.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_imported_party') IS NULL THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  -- The definer below is owned by jobguard_migration, and FORCE RLS applies to the owner: it may add only the bound
  -- tenant's and bound firm's rows.
  DROP POLICY IF EXISTS v2_imported_party_record ON app.v2_imported_party;
  CREATE POLICY v2_imported_party_record ON app.v2_imported_party FOR INSERT TO jobguard_migration
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));

  CREATE OR REPLACE FUNCTION app.v2_record_imported_party(row_key text, customer uuid, site uuid, import uuid, actor uuid)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  DECLARE
    t uuid := app.lp11_policy_tenant();
    firm text := app.current_firm_profile_key();
  BEGIN
    IF t IS NULL OR firm IS NULL OR customer IS NULL THEN
      RAISE EXCEPTION 'V2_IMPORTED_PARTY_REFUSED' USING ERRCODE = '42501';
    END IF;
    -- A party is claimed only while nothing else reaches it: no job's binding, no job.parties event naming it (the
    -- ways 2106's party rule finds its jobs) and no earlier import by any firm. The import writes the customer and
    -- site in the same transaction just before this, so a party another firm reaches is refused, never shown.
    IF EXISTS (SELECT 1 FROM app.job_party_binding b WHERE b.tenant_id = t
          AND (b.customer_id = customer OR b.paying_party_id = customer OR (site IS NOT NULL AND b.site_id = site)))
      OR EXISTS (SELECT 1 FROM app.audit_event e WHERE e.tenant_id = t
          AND e.event_type IN ('job.parties.create_customer', 'job.parties.revise_customer', 'job.parties.create_site')
          AND (e.payload -> 'references' ->> 'identityId') IN (customer::text, site::text))
      OR EXISTS (SELECT 1 FROM app.v2_imported_party i WHERE i.tenant_id = t
          AND (i.customer_id = customer OR (site IS NOT NULL AND i.site_id = site))) THEN
      RAISE EXCEPTION 'V2_IMPORTED_PARTY_REFUSED' USING ERRCODE = '42501';
    END IF;
    INSERT INTO app.v2_imported_party (tenant_id, firm_key, row_key, customer_id, site_id, import_id, actor_membership_id)
      VALUES (t, firm, row_key, customer, site, import, actor);
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_record_imported_party(text, uuid, uuid, uuid, uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_record_imported_party(text, uuid, uuid, uuid, uuid) TO jobguard_runtime;
  REVOKE INSERT ON app.v2_imported_party FROM jobguard_runtime;
END
$v2$;
COMMIT;
