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
  REVOKE ALL ON app.v2_firm_default FROM PUBLIC, jobguard_identity, jobguard_worker, jobguard_shadow,
    jobguard_infrastructure;
  GRANT SELECT, INSERT ON app.v2_firm_default TO jobguard_runtime;
END
$v2$;
COMMIT;
