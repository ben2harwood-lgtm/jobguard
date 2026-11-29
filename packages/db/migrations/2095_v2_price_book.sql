-- Q92 / V2 price book. The practice firm's own rates, which fill in quote prices the builder did not say.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  SET LOCAL ROLE jobguard_migration;
  -- A rate belongs to the firm, not to a job. Rows are immutable: a change of price, or taking a rate out of
  -- the book, is the next revision of the same rate_id, in the same firm. Prices are whole pence.
  CREATE TABLE IF NOT EXISTS app.v2_price_book_rate (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    rate_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
    previous_revision integer,
    command_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('labour', 'item', 'material')),
    name text NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 100),
    trade text NOT NULL CHECK (trade IN ('Strip-out', 'Carpentry', 'Kitchen fitting', 'Plumbing', 'Electrics', 'Plastering',
      'Tiling', 'Flooring', 'Decorating', 'Roofing', 'Brickwork', 'Groundworks', 'Other')),
    unit text NOT NULL CHECK (unit = btrim(unit) AND length(unit) BETWEEN 1 AND 40),
    pence_per_unit integer NOT NULL CHECK (pence_per_unit BETWEEN 0 AND 10000000),
    markup_basis_points integer NOT NULL CHECK (markup_basis_points BETWEEN 0 AND 50000),
    retired boolean NOT NULL,
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, rate_id, revision),
    UNIQUE (tenant_id, firm_key, rate_id, revision),
    UNIQUE (tenant_id, firm_key, command_id),
    -- Only a material carries a markup; labour is a day or hour rate.
    CHECK (kind = 'material' OR markup_basis_points = 0),
    CHECK (kind <> 'labour' OR lower(unit) IN ('day', 'days', 'hour', 'hours', 'hr', 'hrs')),
    -- Neither check can evaluate to NULL: every later revision must name its predecessor.
    CHECK ((revision = 1) = (previous_revision IS NULL)),
    CHECK (previous_revision IS NULL OR previous_revision = revision - 1),
    FOREIGN KEY (tenant_id, firm_key, rate_id, previous_revision)
      REFERENCES app.v2_price_book_rate (tenant_id, firm_key, rate_id, revision)
  );
  ALTER TABLE app.v2_price_book_rate ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_price_book_rate FORCE ROW LEVEL SECURITY;
  -- V2 practice firms share one backing tenant, so isolate by firm as well as tenant (as 2027 does for crew).
  DROP POLICY IF EXISTS v2_price_book_rate_runtime ON app.v2_price_book_rate;
  CREATE POLICY v2_price_book_rate_runtime ON app.v2_price_book_rate TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  REVOKE ALL ON app.v2_price_book_rate FROM PUBLIC, jobguard_identity, jobguard_worker, jobguard_shadow, jobguard_infrastructure;
  GRANT SELECT, INSERT ON app.v2_price_book_rate TO jobguard_runtime;
END
$v2$;
COMMIT;
