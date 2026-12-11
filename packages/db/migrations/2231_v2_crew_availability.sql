-- Q128 / V2-DF-3. A crew record's working days and days off, so the plan can warn when someone is off.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  -- Each row is the whole availability of one crew record at one moment. Rows are immutable: a change is the
  -- next revision of the same crew record, in the same firm. A crew record with no row has no availability set,
  -- and nothing warns about it.
  CREATE TABLE IF NOT EXISTS app.v2_crew_availability (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    crew_id uuid NOT NULL,
    -- Names the crew record's first revision, so the foreign key below binds this row to the crew record's firm.
    crew_revision integer NOT NULL DEFAULT 1 CHECK (crew_revision = 1),
    revision integer NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
    previous_revision integer,
    command_id uuid NOT NULL,
    -- ISO weekdays, 1 = Monday to 7 = Sunday, in order and without repeats (the application sorts them).
    working_days smallint[] NOT NULL CHECK (
      cardinality(working_days) <= 7 AND working_days <@ ARRAY[1, 2, 3, 4, 5, 6, 7]::smallint[]
      AND array_position(working_days, NULL) IS NULL),
    days_off date[] NOT NULL CHECK (cardinality(days_off) <= 366 AND array_position(days_off, NULL) IS NULL),
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, crew_id, revision),
    UNIQUE (tenant_id, firm_key, crew_id, revision),
    UNIQUE (tenant_id, firm_key, command_id),
    CHECK ((revision = 1) = (previous_revision IS NULL)),
    CHECK (previous_revision IS NULL OR previous_revision = revision - 1),
    FOREIGN KEY (tenant_id, firm_key, crew_id, previous_revision)
      REFERENCES app.v2_crew_availability (tenant_id, firm_key, crew_id, revision),
    -- Only the firm's own crew record can be given availability.
    FOREIGN KEY (tenant_id, firm_key, crew_id, crew_revision)
      REFERENCES app.v2_crew_contact (tenant_id, firm_key, crew_id, revision)
  );
  ALTER TABLE app.v2_crew_availability ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_crew_availability FORCE ROW LEVEL SECURITY;
  -- V2 practice firms share one backing tenant, so isolate by firm as well as tenant.
  DROP POLICY IF EXISTS v2_crew_availability_runtime ON app.v2_crew_availability;
  CREATE POLICY v2_crew_availability_runtime ON app.v2_crew_availability TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  -- Every Ultimate table carries the firm lock, here on its own firm key.
  IF NOT EXISTS (SELECT FROM pg_policy
    WHERE polrelid = 'app.v2_crew_availability'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    CREATE POLICY v2_practice_firm ON app.v2_crew_availability AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (firm_key = (SELECT app.current_firm_profile_key()))
      WITH CHECK (firm_key = (SELECT app.current_firm_profile_key()));
  END IF;
  REVOKE ALL ON app.v2_crew_availability FROM PUBLIC, jobguard_identity, jobguard_worker, jobguard_shadow,
    jobguard_infrastructure;
  GRANT SELECT, INSERT ON app.v2_crew_availability TO jobguard_runtime;
END
$v2$;
COMMIT;
