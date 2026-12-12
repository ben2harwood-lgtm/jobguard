BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  -- H1 AU-01 (MM-03): app.v2_audit_event_firm (2106, 2184) is a SECURITY DEFINER owned by jobguard_migration. These four
  -- firm-owned tables FORCE row level security and name only jobguard_runtime, so the resolver read no row, found no
  -- firm, and every crew contact, price book rate and inbound mail event was hidden from its own firm too (fail
  -- closed). As 2258 does for v2_firm_default, give the owner a SELECT-only policy bound to the request's own tenant
  -- AND firm: a firm's event resolves to that firm for that firm only, and another firm's row stays unreadable, so it
  -- resolves to nothing and stays hidden. The resolver still answers one firm key; it never returns a row. No write
  -- policy or grant is added. Drop-and-create, so a re-run leaves exactly one policy per table.
  DROP POLICY IF EXISTS v2_audit_firm_resolver ON app.v2_crew_contact;
  CREATE POLICY v2_audit_firm_resolver ON app.v2_crew_contact FOR SELECT TO jobguard_migration
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  DROP POLICY IF EXISTS v2_audit_firm_resolver ON app.v2_price_book_rate;
  CREATE POLICY v2_audit_firm_resolver ON app.v2_price_book_rate FOR SELECT TO jobguard_migration
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  IF to_regclass('app.v2_inbound_item') IS NOT NULL THEN
    DROP POLICY IF EXISTS v2_audit_firm_resolver ON app.v2_inbound_item;
    CREATE POLICY v2_audit_firm_resolver ON app.v2_inbound_item FOR SELECT TO jobguard_migration
      USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  END IF;
  -- Except the command table. An address_created event names its client command id, which is unique only per firm, and
  -- 2184's resolver gives it an owner only when exactly one firm used that id. Bound to the caller's firm, the resolver
  -- would see only the caller's use of an id, call it unique, and show another firm's address event (and its address)
  -- to whichever firm reused the id. So the owner reads every firm's command rows in the request's tenant: an id used
  -- by two firms stays unresolved, and its events stay hidden from both (fail closed), exactly as the administrator
  -- resolves them. The resolver still returns only a firm key, never a row, and a caller only ever compares it with
  -- its own firm.
  IF to_regclass('app.v2_inbound_command') IS NOT NULL THEN
    DROP POLICY IF EXISTS v2_audit_firm_resolver ON app.v2_inbound_command;
    CREATE POLICY v2_audit_firm_resolver ON app.v2_inbound_command FOR SELECT TO jobguard_migration
      USING (tenant_id = (SELECT app.lp11_policy_tenant()));
  END IF;
END $v2$;
COMMIT;
