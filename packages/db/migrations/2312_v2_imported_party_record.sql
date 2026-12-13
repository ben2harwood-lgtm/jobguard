-- H1 IP-01 (desktop Codex 7671317926 on #1362). 2303 let the runtime role INSERT into app.v2_imported_party directly,
-- and its foreign keys check only the tenant, so a row could name a customer or site another firm reaches through its
-- own jobs; 2303's v2_party_hidden arm would then show that party's revisions to the importing firm. The import now
-- records ownership only through app.v2_record_imported_party, which creates the customer (and site) identity rows
-- itself, in the same statement as the ownership row: an id that already exists, or that another transaction is
-- creating, fails on the primary key (23505, after that transaction ends), so only a party this call made can be
-- claimed, with no window between a check and the insert (desktop Codex 7672073363). Runtime loses INSERT on the table.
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
    -- The identities are made here, never taken: a customer or site id that exists already (another firm's, or one
    -- being made by an open transaction) fails on the primary key, so the import can only own what it creates.
    INSERT INTO app.customer (tenant_id, id) VALUES (t, customer);
    IF site IS NOT NULL THEN
      INSERT INTO app.site (tenant_id, id) VALUES (t, site);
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
