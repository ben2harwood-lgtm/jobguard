-- Q133 / V2 VAT safety gate. Before any V2 invoice issue the builder confirms the job is standard-rated; the answers are
-- kept with the issue command. A firm that isn't VAT-registered with a number can never issue an invoice showing VAT.
-- Two relations of their own: main's invoice tables, routines and rounding are unchanged.
BEGIN;
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  -- The firm's VAT registration, as immutable revisions. Registered means a GB number of 9 or 12 digits; not registered
  -- means no number. Format only: a check-digit test could refuse a real number.
  CREATE TABLE IF NOT EXISTS app.v2_firm_vat_registration (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    revision integer NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
    previous_revision integer,
    command_id uuid NOT NULL,
    registered boolean NOT NULL,
    vat_number text CHECK (vat_number ~ '^GB([0-9]{9}|[0-9]{12})$'),
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, firm_key, revision),
    UNIQUE (tenant_id, firm_key, command_id),
    CHECK (registered = (vat_number IS NOT NULL)),
    CHECK ((revision = 1) = (previous_revision IS NULL)),
    CHECK (previous_revision IS NULL OR previous_revision = revision - 1),
    FOREIGN KEY (tenant_id, firm_key, previous_revision) REFERENCES app.v2_firm_vat_registration (tenant_id, firm_key, revision)
  );
  -- The builder's standard-rated answers for one invoice issue command, with the registration they were given against.
  CREATE TABLE IF NOT EXISTS app.v2_invoice_vat_checklist (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    job_id uuid NOT NULL,
    issue_command_id uuid NOT NULL,
    registration_revision integer NOT NULL,
    vat_number text NOT NULL CHECK (vat_number ~ '^GB([0-9]{9}|[0-9]{12})$'),
    answers jsonb NOT NULL CHECK (jsonb_typeof(answers) = 'object'),
    -- Codex round 3: the whole issue command (recipient, date, account revision...) the answers were given for, so a
    -- refused issue retried under the same command id can't change its commercial details.
    issue_digest text NOT NULL CHECK (issue_digest ~ '^[a-f0-9]{64}$'),
    actor_membership_id uuid NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, job_id, issue_command_id),
    UNIQUE (tenant_id, issue_command_id),
    FOREIGN KEY (tenant_id, job_id) REFERENCES app.job (tenant_id, id),
    FOREIGN KEY (tenant_id, firm_key, registration_revision)
      REFERENCES app.v2_firm_vat_registration (tenant_id, firm_key, revision)
  );
  ALTER TABLE app.v2_firm_vat_registration ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_firm_vat_registration FORCE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_invoice_vat_checklist ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_invoice_vat_checklist FORCE ROW LEVEL SECURITY;
  -- V2 practice firms share one backing tenant: each row is the bound firm's, and a checklist also needs a job the
  -- firm can see (2106's job-bound lock).
  DROP POLICY IF EXISTS v2_firm_vat_registration_runtime ON app.v2_firm_vat_registration;
  CREATE POLICY v2_firm_vat_registration_runtime ON app.v2_firm_vat_registration TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  IF NOT EXISTS (SELECT FROM pg_policy
    WHERE polrelid = 'app.v2_firm_vat_registration'::regclass AND polname = 'v2_practice_firm'
  ) THEN
    CREATE POLICY v2_practice_firm ON app.v2_firm_vat_registration AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (firm_key = (SELECT app.current_firm_profile_key()))
      WITH CHECK (firm_key = (SELECT app.current_firm_profile_key()));
  END IF;
  DROP POLICY IF EXISTS v2_invoice_vat_checklist_runtime ON app.v2_invoice_vat_checklist;
  CREATE POLICY v2_invoice_vat_checklist_runtime ON app.v2_invoice_vat_checklist TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_invoice_vat_checklist;
  CREATE POLICY v2_practice_firm ON app.v2_invoice_vat_checklist AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j
      WHERE (j.tenant_id, j.id) = (v2_invoice_vat_checklist.tenant_id, v2_invoice_vat_checklist.job_id)));
  -- 2235's issue-time hold (app.v2_vat_gate_hold, owned by jobguard_migration and called only inside the issuing
  -- routine) re-reads both in the issuing transaction. Read-only; the hold itself filters by the bound firm.
  DROP POLICY IF EXISTS v2_firm_vat_registration_owner ON app.v2_firm_vat_registration;
  CREATE POLICY v2_firm_vat_registration_owner ON app.v2_firm_vat_registration FOR SELECT TO jobguard_migration
    USING (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid);
  DROP POLICY IF EXISTS v2_invoice_vat_checklist_owner ON app.v2_invoice_vat_checklist;
  CREATE POLICY v2_invoice_vat_checklist_owner ON app.v2_invoice_vat_checklist FOR SELECT TO jobguard_migration
    USING (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid);
  REVOKE ALL ON app.v2_firm_vat_registration, app.v2_invoice_vat_checklist FROM PUBLIC, jobguard_identity,
    jobguard_worker, jobguard_shadow, jobguard_infrastructure;
  GRANT SELECT, INSERT ON app.v2_firm_vat_registration, app.v2_invoice_vat_checklist TO jobguard_runtime;
END
$v2$;
COMMIT;
