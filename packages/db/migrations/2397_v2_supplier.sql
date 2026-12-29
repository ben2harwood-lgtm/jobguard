-- v2-after: 2358_v2_firm_default
-- Q146 / DF-15. Your suppliers list: merchants the builder saves once (name, branch,
-- order email, account number, trades) and picks from later. Practice data only.
-- main's app.merchant is not reused: it is the material-rate catalogue, keyed by name,
-- written by main's material-rate command and isolated by the practice material digest,
-- and it has no place for a branch, an order email, an account number or trades.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;
  -- Each trade is one trimmed word or phrase; a supplier lists up to 12.
  CREATE OR REPLACE FUNCTION app.v2_supplier_trades_valid(trades text[]) RETURNS boolean
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $f$
    SELECT cardinality(trades) <= 12
      AND (cardinality(trades) = 0 OR array_ndims(trades) = 1)
      AND NOT EXISTS (SELECT FROM unnest(trades) t WHERE t IS NULL OR t <> btrim(t) OR length(t) NOT BETWEEN 1 AND 60)
      -- The same trade twice, in any case, is one trade.
      AND cardinality(trades) = (SELECT count(DISTINCT lower(t)) FROM unnest(trades) t)
  $f$;
  REVOKE ALL ON FUNCTION app.v2_supplier_trades_valid(text[]) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_supplier_trades_valid(text[]) TO jobguard_runtime;

  -- A supplier belongs to the firm, not to a job. Rows are immutable: a correction,
  -- or taking a supplier off the list, is the next revision of the same supplier_id.
  CREATE TABLE IF NOT EXISTS app.v2_supplier (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    supplier_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
    previous_revision integer,
    command_id uuid NOT NULL,
    display_name text NOT NULL CHECK (display_name = btrim(display_name) AND length(display_name) BETWEEN 1 AND 100),
    branch text CHECK (branch = btrim(branch) AND length(branch) BETWEEN 1 AND 100),
    -- Practice data only, as 2027's crew email: a reserved .invalid address.
    order_email text CHECK (order_email ~ '^[a-z0-9._+-]{1,64}@([a-z0-9-]{1,63}\.)*invalid$'),
    account_number text CHECK (account_number ~ '^[A-Za-z0-9][A-Za-z0-9 /-]{0,38}[A-Za-z0-9]$|^[A-Za-z0-9]$'),
    trades text[] NOT NULL DEFAULT '{}' CHECK (app.v2_supplier_trades_valid(trades)),
    removed boolean NOT NULL DEFAULT false,
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, supplier_id, revision),
    UNIQUE (tenant_id, firm_key, supplier_id, revision),
    UNIQUE (tenant_id, firm_key, command_id),
    -- Neither check can evaluate to NULL: every later revision must name its predecessor.
    CHECK ((revision = 1) = (previous_revision IS NULL)),
    CHECK (previous_revision IS NULL OR previous_revision = revision - 1),
    -- A first revision always adds a supplier to the list.
    CHECK (revision > 1 OR NOT removed),
    FOREIGN KEY (tenant_id, firm_key, supplier_id, previous_revision)
      REFERENCES app.v2_supplier (tenant_id, firm_key, supplier_id, revision)
  );
  ALTER TABLE app.v2_supplier ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_supplier FORCE ROW LEVEL SECURITY;
  -- V2 practice firms share one backing tenant, so isolate by firm as well as tenant.
  DROP POLICY IF EXISTS v2_supplier_runtime ON app.v2_supplier;
  CREATE POLICY v2_supplier_runtime ON app.v2_supplier TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  REVOKE ALL ON app.v2_supplier FROM PUBLIC, jobguard_runtime, jobguard_identity, jobguard_worker, jobguard_shadow, jobguard_infrastructure;
  GRANT SELECT, INSERT ON app.v2_supplier TO jobguard_runtime;

  -- A supplier's audit events name no job, so 2106's v2_audit_event_hidden shows them only when
  -- app.v2_audit_event_firm resolves them to the caller's firm. That resolver runs as this table's owner, which
  -- forced row security also binds: let it read the bound tenant's rows of the caller's own firm, as 2314 does for
  -- crew records and price-book rates.
  DROP POLICY IF EXISTS v2_audit_firm_resolver ON app.v2_supplier;
  CREATE POLICY v2_audit_firm_resolver ON app.v2_supplier FOR SELECT TO jobguard_migration
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));

  -- The resolver as 2358 left it (2303's arms plus 'firm_default'), unchanged, plus 'supplier' (a supplier's id; every
  -- revision carries the first one's firm). The bootstrap re-runs 2303 on every start, then the late migrations in
  -- number order, 2358 before this one (v2-after above), so this body must stay a superset of both.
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
      WHEN 'firm_default' THEN (SELECT min(x.firm_key) FROM app.v2_firm_default x WHERE x.tenant_id = t AND x.firm_key = sr)
      WHEN 'supplier' THEN (SELECT min(x.firm_key) FROM app.v2_supplier x WHERE x.tenant_id = t AND x.supplier_id::text = lower(sr))
    END;
  END $fn$;
  REVOKE ALL ON FUNCTION app.v2_audit_event_firm(uuid, text, text) FROM PUBLIC;
END
$v2$;
COMMIT;
