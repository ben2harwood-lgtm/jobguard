-- Q130 / V2-DF-5. The cost behind each price-book material line on the job's exact accepted quote revision, seeded once
-- into the materials list. The accepted line keeps only its sell price, so the cost is the one rate revision that gave
-- that exact price; a line whose cost can't be told is listed as unknown, never given a guessed cost. Its own relations,
-- so 2079's material lines (and the merchant enquiry built from them) never carry a cost.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  -- One seed per accepted quote revision: the command that made it, and the lines whose cost couldn't be told.
  CREATE TABLE IF NOT EXISTS app.v2_material_seed (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    job_id uuid NOT NULL,
    quote_revision_id uuid NOT NULL,
    command_id uuid NOT NULL,
    unknown jsonb NOT NULL CHECK (jsonb_typeof(unknown) = 'array'),
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, job_id, quote_revision_id),
    UNIQUE (tenant_id, firm_key, job_id, quote_revision_id),
    UNIQUE (tenant_id, command_id),
    FOREIGN KEY (tenant_id, job_id, quote_revision_id) REFERENCES app.quote_revision (tenant_id, job_id, id)
  );
  -- Codex round 3: a cost row names the whole quote-line identity (job, revision, scope item and line), so a line from
  -- another job or revision of the tenant can't stand in. main's quote_line keys only (tenant, id) and (tenant, revision,
  -- scope item); this V2-only unique index gives the composite key one target.
  CREATE UNIQUE INDEX IF NOT EXISTS v2_quote_line_identity
    ON app.quote_line (tenant_id, job_id, quote_revision_id, scope_item_id, id);
  -- One row per costed accepted line. Immutable: a later price-book edit never changes a cost already seeded.
  CREATE TABLE IF NOT EXISTS app.v2_material_cost (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    job_id uuid NOT NULL,
    quote_revision_id uuid NOT NULL,
    quote_line_id uuid NOT NULL,
    scope_item_id uuid NOT NULL,
    rate_id uuid NOT NULL,
    rate_revision integer NOT NULL,
    cost_pence_per_unit integer NOT NULL CHECK (cost_pence_per_unit BETWEEN 1 AND 10000000),
    sell_pence_per_unit integer NOT NULL CHECK (sell_pence_per_unit >= 0),
    quantity_decimal varchar(40) NOT NULL CHECK (quantity_decimal ~ '^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$'),
    unit varchar(40),
    cost_pence bigint NOT NULL CHECK (cost_pence >= 0),
    -- The materials-list line this seed started, or null when the builder already had a line for that item.
    seeded_line_key varchar(64) CHECK (seeded_line_key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
    PRIMARY KEY (tenant_id, job_id, quote_line_id),
    FOREIGN KEY (tenant_id, firm_key, job_id, quote_revision_id)
      REFERENCES app.v2_material_seed (tenant_id, firm_key, job_id, quote_revision_id),
    FOREIGN KEY (tenant_id, job_id, quote_revision_id, scope_item_id, quote_line_id)
      REFERENCES app.quote_line (tenant_id, job_id, quote_revision_id, scope_item_id, id),
    -- Only the firm's own rate revision can be the cost.
    FOREIGN KEY (tenant_id, firm_key, rate_id, rate_revision)
      REFERENCES app.v2_price_book_rate (tenant_id, firm_key, rate_id, revision)
  );
  ALTER TABLE app.v2_material_seed ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_material_seed FORCE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_material_cost ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_material_cost FORCE ROW LEVEL SECURITY;
  -- V2 practice firms share one backing tenant: the runtime rule keys each row to the bound firm, and the firm lock
  -- (the 2106 job-bound guard's shape) to a job the firm can see.
  DROP POLICY IF EXISTS v2_material_seed_runtime ON app.v2_material_seed;
  CREATE POLICY v2_material_seed_runtime ON app.v2_material_seed TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  DROP POLICY IF EXISTS v2_material_cost_runtime ON app.v2_material_cost;
  CREATE POLICY v2_material_cost_runtime ON app.v2_material_cost TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_material_seed;
  CREATE POLICY v2_practice_firm ON app.v2_material_seed AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_material_seed.tenant_id, v2_material_seed.job_id)));
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_material_cost;
  CREATE POLICY v2_practice_firm ON app.v2_material_cost AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_material_cost.tenant_id, v2_material_cost.job_id)));
  REVOKE ALL ON app.v2_material_seed, app.v2_material_cost FROM PUBLIC, jobguard_identity, jobguard_worker,
    jobguard_shadow, jobguard_infrastructure;
  GRANT SELECT, INSERT ON app.v2_material_seed, app.v2_material_cost TO jobguard_runtime;
END
$v2$;
COMMIT;
