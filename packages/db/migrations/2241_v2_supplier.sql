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
END
$v2$;
COMMIT;
