-- Q129 / V2-DF-4. A builder-only cost day-rate per crew record, so job profit can show the expected labour cost of the
-- plan's assigned crew-days. Its own relation, beside 2027's crew contact and 2202's availability, so neither changes.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  -- Each row is one crew record's day-rate at one moment, in whole pence, ex-VAT. Rows are immutable: a change is the
  -- next revision of the same crew record, in the same firm. A crew record with no row has no rate, and its days are
  -- counted as unrated, never as zero.
  CREATE TABLE IF NOT EXISTS app.v2_crew_cost_rate (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    crew_id uuid NOT NULL,
    -- Names the crew record's first revision, so the foreign key below binds this row to the crew record's firm.
    crew_revision integer NOT NULL DEFAULT 1 CHECK (crew_revision = 1),
    revision integer NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
    previous_revision integer,
    command_id uuid NOT NULL,
    day_rate_pence bigint NOT NULL CHECK (day_rate_pence BETWEEN 0 AND 10000000),
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, crew_id, revision),
    UNIQUE (tenant_id, firm_key, crew_id, revision),
    UNIQUE (tenant_id, firm_key, command_id),
    CHECK ((revision = 1) = (previous_revision IS NULL)),
    CHECK (previous_revision IS NULL OR previous_revision = revision - 1),
    FOREIGN KEY (tenant_id, firm_key, crew_id, previous_revision)
      REFERENCES app.v2_crew_cost_rate (tenant_id, firm_key, crew_id, revision),
    -- Only the firm's own crew record can be given a rate.
    FOREIGN KEY (tenant_id, firm_key, crew_id, crew_revision)
      REFERENCES app.v2_crew_contact (tenant_id, firm_key, crew_id, revision)
  );
  ALTER TABLE app.v2_crew_cost_rate ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_crew_cost_rate FORCE ROW LEVEL SECURITY;
  -- V2 practice firms share one backing tenant, so isolate by firm as well as tenant.
  DROP POLICY IF EXISTS v2_crew_cost_rate_runtime ON app.v2_crew_cost_rate;
  CREATE POLICY v2_crew_cost_rate_runtime ON app.v2_crew_cost_rate TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  -- Every Ultimate table carries the firm lock, here on its own firm key.
  IF NOT EXISTS (SELECT FROM pg_policy
    WHERE polrelid = 'app.v2_crew_cost_rate'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    CREATE POLICY v2_practice_firm ON app.v2_crew_cost_rate AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (firm_key = (SELECT app.current_firm_profile_key()))
      WITH CHECK (firm_key = (SELECT app.current_firm_profile_key()));
  END IF;
  REVOKE ALL ON app.v2_crew_cost_rate FROM PUBLIC, jobguard_identity, jobguard_worker, jobguard_shadow,
    jobguard_infrastructure;
  GRANT SELECT, INSERT ON app.v2_crew_cost_rate TO jobguard_runtime;
END
$v2$;
COMMIT;
