BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  -- H1 MM-03: app.v2_audit_event_firm (2106, 2184) is a SECURITY DEFINER owned by jobguard_migration. These four
  -- firm-owned tables FORCE row level security and name only jobguard_runtime, so the resolver read no row, found no
  -- firm, and every crew contact, price book rate and inbound mail event was hidden from its own firm too (fail
  -- closed). As 0757 does for firm_profile, give the owner a SELECT-only policy, bound to the request's own tenant.
  -- The resolver still answers one firm key; it never returns a row. No write policy or grant is added.
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.v2_crew_contact'::regclass AND polname = 'v2_audit_firm_resolver') THEN
    CREATE POLICY v2_audit_firm_resolver ON app.v2_crew_contact FOR SELECT TO jobguard_migration
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
  END IF;
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.v2_price_book_rate'::regclass AND polname = 'v2_audit_firm_resolver') THEN
    CREATE POLICY v2_audit_firm_resolver ON app.v2_price_book_rate FOR SELECT TO jobguard_migration
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
  END IF;
  IF to_regclass('app.v2_inbound_item') IS NOT NULL AND NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.v2_inbound_item'::regclass AND polname = 'v2_audit_firm_resolver') THEN
    CREATE POLICY v2_audit_firm_resolver ON app.v2_inbound_item FOR SELECT TO jobguard_migration
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
  END IF;
  IF to_regclass('app.v2_inbound_command') IS NOT NULL AND NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.v2_inbound_command'::regclass AND polname = 'v2_audit_firm_resolver') THEN
    CREATE POLICY v2_audit_firm_resolver ON app.v2_inbound_command FOR SELECT TO jobguard_migration
      USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
  END IF;
END $v2$;
COMMIT;
