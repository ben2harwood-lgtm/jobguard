-- Q147 / V2-DF-16. A firm's own defaults: the markup a new price-book material starts with, the deposit a new payment
-- schedule starts with, and the days-to-pay the firm works to. They only pre-fill a form the builder still saves;
-- nothing reads them to change an issued figure, a saved rate or a saved schedule. VAT status and number stay in
-- Q133's firm VAT registration (no second field here).
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  -- One row per change, immutable: a change is the firm's next revision. A firm with no row has no defaults.
  CREATE TABLE IF NOT EXISTS app.v2_firm_default (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    revision integer NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
    previous_revision integer,
    command_id uuid NOT NULL,
    -- The price book's own limit (PRICE_BOOK_MAX_MARKUP_BASIS_POINTS, 500%).
    markup_basis_points integer NOT NULL CHECK (markup_basis_points BETWEEN 0 AND 50000),
    -- No deposit default, or a deposit of 0.01% to 100% on acceptance.
    deposit_basis_points integer CHECK (deposit_basis_points BETWEEN 1 AND 10000),
    days_to_pay integer CHECK (days_to_pay BETWEEN 0 AND 365),
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, firm_key, revision),
    UNIQUE (tenant_id, firm_key, command_id),
    CHECK ((revision = 1) = (previous_revision IS NULL)),
    CHECK (previous_revision IS NULL OR previous_revision = revision - 1),
    FOREIGN KEY (tenant_id, firm_key, previous_revision) REFERENCES app.v2_firm_default (tenant_id, firm_key, revision)
  );
  ALTER TABLE app.v2_firm_default ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_firm_default FORCE ROW LEVEL SECURITY;
  -- V2 practice firms share one backing tenant, so isolate by firm as well as tenant.
  DROP POLICY IF EXISTS v2_firm_default_runtime ON app.v2_firm_default;
  CREATE POLICY v2_firm_default_runtime ON app.v2_firm_default TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  -- Every Ultimate table carries the firm lock, here on its own firm key.
  IF NOT EXISTS (SELECT FROM pg_policy
    WHERE polrelid = 'app.v2_firm_default'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    CREATE POLICY v2_practice_firm ON app.v2_firm_default AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (firm_key = (SELECT app.current_firm_profile_key()))
      WITH CHECK (firm_key = (SELECT app.current_firm_profile_key()));
  END IF;
  -- The audit resolver below is a definer owned by jobguard_migration, and FORCE RLS applies to the owner too, so it
  -- reads the bound firm's own rows through this (as firm_profile_bound_reader does for firm_profile): a firm's
  -- "defaults recorded" event resolves to that firm for that firm only. No write policy or grant is added.
  DROP POLICY IF EXISTS v2_firm_default_bound_reader ON app.v2_firm_default;
  CREATE POLICY v2_firm_default_bound_reader ON app.v2_firm_default FOR SELECT TO jobguard_migration
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  REVOKE ALL ON app.v2_firm_default FROM PUBLIC, jobguard_identity, jobguard_worker, jobguard_shadow,
    jobguard_infrastructure;
  GRANT SELECT, INSERT ON app.v2_firm_default TO jobguard_runtime;
END
$v2$;
COMMIT;

-- A transaction of its own: the block above ends with SET LOCAL ROLE jobguard_migration, and this one needs the
-- administrator.
BEGIN;
-- Codex round 1 on #1376: the "defaults recorded" audit event named the firm_profile row, which a firm that never
-- saved a profile doesn't have, so 2106 hid the event from its own firm. It now names the firm's defaults
-- ('firm_default', ref = the firm key), resolved to the firm only when that firm has a defaults row. This is 2184's
-- resolver with one WHEN added; the other branches are unchanged. The bootstrap runs this after 2184, as superuser
-- (2106 created the function as the administrator).
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regprocedure('app.v2_audit_event_firm(uuid, text, text)') IS NULL
    OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  CREATE OR REPLACE FUNCTION app.v2_audit_event_firm(t uuid, st text, sr text)
  RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$ BEGIN
    -- plpgsql, so the body is read at the first call: audit_export.v2_firm_key is added further down.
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
      WHEN 'firm_default' THEN (SELECT min(x.firm_key) FROM app.v2_firm_default x WHERE x.tenant_id = t AND x.firm_key = sr)
    END;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_audit_event_firm(uuid, text, text) FROM PUBLIC;
END
$v2$;
COMMIT;
