-- Q149 / V2-K5B-2 stage and deposit invoices (RED money). The builder issues one exact K5B-1 draft as a VAT invoice:
-- Q133's gate first (the same checklist table, keyed by the issue command), a number from Q150's per-firm run, VAT at
-- main's standard rate (net / 5, half up), and the tax point is the issue date. Main's app.customer_invoice holds one
-- invoice per final account revision and can't hold a stage invoice, so stage invoices, their receipts and reversals
-- are V2 relations that copy main's receipt rules (attested, manual provenance, overpayment kept as credit, reversal
-- by the same firm). Nothing in main's tables changes.
--
-- No double VAT: when the final invoice is issued, every issued stage invoice of the job is written beside it in
-- app.v2_final_invoice_deduction, with its number, net and VAT copied from the stage invoice row (never recomputed),
-- in the same transaction (one added line in 2222's V2 issue routine, after 2308's). Main's customer_invoice keeps its
-- full figures; V2's money view, balance due and the accounts export read net and VAT due as full less deductions.
-- A stage invoice can't be issued once the job has a final invoice, and an issued draft can't be withdrawn. Credit
-- notes aren't reachable on V2 (Q133), so a stage invoice is never credited and never drops out after issue.
BEGIN;

DO $v2$
DECLARE
  body text;
  anchor constant text := E' result:=jsonb_build_object(''invoiceId'',invoice_id,''invoiceNumber'',number,';
  deduction_line constant text := E' PERFORM app.v2_record_final_deductions(p_tenant,p_job,invoice_id,p_kind);\n';
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, as 2308.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_invoice_number_run') IS NULL OR to_regclass('app.v2_stage_invoice_draft') IS NULL
    OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE TABLE IF NOT EXISTS app.v2_stage_invoice (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    id uuid NOT NULL,
    job_id uuid NOT NULL,
    quote_revision_id uuid NOT NULL,
    stage_index integer NOT NULL,
    draft_no integer NOT NULL,
    command_id uuid NOT NULL,
    request_digest char(64) NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
    invoice_number text NOT NULL CHECK (invoice_number ~ '^[A-Z0-9]{1,10}-[0-9]{1,9}$'),
    issued_on date NOT NULL CHECK (issued_on BETWEEN DATE '2000-01-01' AND DATE '2999-12-31'),
    vat_number text NOT NULL CHECK (vat_number ~ '^GB([0-9]{9}|[0-9]{12})$'),
    registration_revision integer NOT NULL CHECK (registration_revision >= 1),
    net_pence bigint NOT NULL CHECK (net_pence > 0 AND net_pence <= 1000000000000),
    tax_pence bigint NOT NULL CHECK (tax_pence >= 0),
    total_pence bigint NOT NULL CHECK (total_pence = net_pence + tax_pence),
    actor_membership_id uuid NOT NULL,
    -- Codex P1 (AGENTS 5.3): the builder's approved Decision for this exact issue (amount, request digest, draft).
    authorization_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, command_id),
    UNIQUE (tenant_id, invoice_number),
    UNIQUE (tenant_id, authorization_id),
    FOREIGN KEY (tenant_id, authorization_id) REFERENCES app.action_authorization (tenant_id, id),
    UNIQUE (tenant_id, job_id, id),
    -- One issue per draft, ever.
    UNIQUE (tenant_id, job_id, quote_revision_id, stage_index, draft_no),
    FOREIGN KEY (tenant_id, job_id, quote_revision_id, stage_index, draft_no)
      REFERENCES app.v2_stage_invoice_draft (tenant_id, job_id, quote_revision_id, stage_index, draft_no),
    -- VAT is main's standard rate on the stage net: net / 5, half up.
    CHECK (tax_pence = (net_pence * 2 + 5) / 10)
  );
  CREATE TABLE IF NOT EXISTS app.v2_stage_invoice_payment (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    id uuid NOT NULL,
    job_id uuid NOT NULL,
    stage_invoice_id uuid NOT NULL,
    command_id uuid NOT NULL,
    request_digest char(64) NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
    paid_on date NOT NULL CHECK (paid_on BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
    amount_pence bigint NOT NULL CHECK (amount_pence BETWEEN 1 AND 1000000000000),
    currency char(3) NOT NULL DEFAULT 'GBP' CHECK (currency = 'GBP'),
    method varchar(24) NOT NULL CHECK (method IN ('bank_transfer', 'cash', 'card_elsewhere', 'cheque', 'other')),
    reference varchar(120) NOT NULL CHECK (reference = btrim(reference) AND length(reference) BETWEEN 1 AND 120),
    builder_attested boolean NOT NULL DEFAULT true CHECK (builder_attested),
    provenance varchar(32) NOT NULL DEFAULT 'manual_builder_attestation' CHECK (provenance = 'manual_builder_attestation'),
    actor_membership_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, command_id),
    FOREIGN KEY (tenant_id, job_id, stage_invoice_id) REFERENCES app.v2_stage_invoice (tenant_id, job_id, id)
  );
  CREATE TABLE IF NOT EXISTS app.v2_stage_invoice_payment_reversal (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    payment_id uuid NOT NULL,
    command_id uuid NOT NULL,
    request_digest char(64) NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
    reason varchar(240) NOT NULL CHECK (reason = btrim(reason) AND length(reason) BETWEEN 3 AND 240),
    actor_membership_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, payment_id),
    UNIQUE (tenant_id, command_id),
    FOREIGN KEY (tenant_id, payment_id) REFERENCES app.v2_stage_invoice_payment (tenant_id, id)
  );
  CREATE TABLE IF NOT EXISTS app.v2_final_invoice_deduction (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    final_invoice_id uuid NOT NULL,
    job_id uuid NOT NULL,
    stage_invoice_id uuid NOT NULL,
    stage_invoice_number text NOT NULL,
    net_pence bigint NOT NULL,
    tax_pence bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, final_invoice_id, stage_invoice_id),
    UNIQUE (tenant_id, stage_invoice_id),
    FOREIGN KEY (tenant_id, job_id, final_invoice_id) REFERENCES app.customer_invoice (tenant_id, job_id, id),
    FOREIGN KEY (tenant_id, job_id, stage_invoice_id) REFERENCES app.v2_stage_invoice (tenant_id, job_id, id)
  );

  -- Insert-only for everyone: a stage invoice, receipt, reversal or deduction is never changed or removed.
  CREATE OR REPLACE FUNCTION app.v2_stage_invoice_immutable() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    RAISE EXCEPTION 'V2_STAGE_INVOICE_IMMUTABLE' USING ERRCODE = '42501';
  END
  $fn$;
  -- One lock per draft, taken by its issue and its withdrawal (Codex P1): whichever comes second waits, then sees the
  -- first's committed row, so a draft is never both issued and withdrawn (and redrafted and issued again).
  CREATE OR REPLACE FUNCTION app.v2_stage_draft_lock(t uuid, j uuid, r uuid, s integer, d integer) RETURNS void
  LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT pg_advisory_xact_lock(hashtextextended(concat_ws(':', 'v2-stage-draft', t, j, r, s, d), 149));
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_stage_draft_lock(uuid, uuid, uuid, integer, integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_stage_draft_lock(uuid, uuid, uuid, integer, integer) TO jobguard_runtime;
  -- An issued draft can't be withdrawn: it is history behind an issued invoice. Runs as the caller, so it sees the
  -- caller's own firm's stage invoices.
  CREATE OR REPLACE FUNCTION app.v2_stage_draft_issued_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    PERFORM app.v2_stage_draft_lock(NEW.tenant_id, NEW.job_id, NEW.quote_revision_id, NEW.stage_index, NEW.draft_no);
    IF EXISTS (SELECT FROM app.v2_stage_invoice s WHERE (s.tenant_id, s.job_id, s.quote_revision_id, s.stage_index, s.draft_no)
      = (NEW.tenant_id, NEW.job_id, NEW.quote_revision_id, NEW.stage_index, NEW.draft_no)) THEN
      RAISE EXCEPTION 'STAGE_DRAFT_ISSUED' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END
  $fn$;
  DROP TRIGGER IF EXISTS v2_stage_draft_issued_guard ON app.v2_stage_invoice_draft_withdrawal;
  CREATE TRIGGER v2_stage_draft_issued_guard BEFORE INSERT ON app.v2_stage_invoice_draft_withdrawal
    FOR EACH ROW EXECUTE FUNCTION app.v2_stage_draft_issued_guard();

  -- The number comes only from inside the issue below (a trigger), never from a direct call: runtime can't reach the
  -- allocator, and this definer refuses outside a trigger, so no number is taken without a stage invoice row.
  CREATE OR REPLACE FUNCTION app.v2_stage_invoice_number(p_document uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR pg_trigger_depth() < 1 OR p_document IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN app.v2_allocate_invoice_number(app.current_tenant(), 'stage', p_document);
  END
  $fn$;
  ALTER FUNCTION app.v2_stage_invoice_number(uuid) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_stage_invoice_number(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_stage_invoice_number(uuid) TO jobguard_runtime;

  -- Codex P1 (AGENTS 5.3): the builder's press of Issue creates and approves the Decision for this exact issue here,
  -- because runtime can't write approvals (0557). Only for a command that has passed this firm's VAT gate on this job
  -- and isn't issued yet: the approval takes the checklist's request digest (which names the builder), never the
  -- caller's. Its resolution is recorded under the practice membership, as main's practice final invoice records it
  -- (DEMO_MEMBERSHIP_ID); the builder is on the checklist and the stage invoice row. The issue trigger then checks the
  -- draft number and total against the row.
  CREATE OR REPLACE FUNCTION app.v2_stage_invoice_approve(p_job uuid, p_command uuid, p_draft_no integer, p_total bigint)
  RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    t uuid := app.current_tenant();
    firm text := app.current_firm_profile_key();
    gate app.v2_invoice_vat_checklist;
    decision_id uuid := gen_random_uuid(); resolution_id uuid := gen_random_uuid(); authorization_id uuid := gen_random_uuid();
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR firm IS NULL OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid
      OR p_job IS NULL OR p_command IS NULL OR p_draft_no IS NULL OR p_total IS NULL OR p_total <= 0 THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO gate FROM app.v2_invoice_vat_checklist c
      WHERE (c.tenant_id, c.job_id, c.issue_command_id) = (t, p_job, p_command) AND c.firm_key = firm;
    IF NOT FOUND OR EXISTS (SELECT FROM app.v2_stage_invoice s WHERE s.tenant_id = t AND s.command_id = p_command) THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    INSERT INTO app.decision (id, tenant_id, subject_type, subject_ref, action_type)
      VALUES (decision_id, t, 'job', p_job::text, 'v2_stage_invoice.issue');
    INSERT INTO app.decision_resolution (id, tenant_id, decision_id, resolution, actor_membership_id)
      VALUES (resolution_id, t, decision_id, 'approved', 'd1500000-0000-4000-8000-000000000003'::uuid);
    INSERT INTO app.action_authorization (id, tenant_id, decision_id, resolution_id, actor_membership_id, action_type, recipient,
      content_hash, aggregate_revision, amount_pence, currency, policy_version, expires_at)
    VALUES (authorization_id, t, decision_id, resolution_id, 'd1500000-0000-4000-8000-000000000003'::uuid, 'v2_stage_invoice.issue', NULL,
      gate.issue_digest, p_draft_no, p_total, 'GBP', 'candidate_m1_standard_v1', transaction_timestamp() + interval '5 minutes');
    RETURN authorization_id;
  END
  $fn$;
  ALTER FUNCTION app.v2_stage_invoice_approve(uuid, uuid, integer, bigint) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_stage_invoice_approve(uuid, uuid, integer, bigint) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_stage_invoice_approve(uuid, uuid, integer, bigint) TO jobguard_runtime;

  -- The issue itself, as the caller (so every read below is the caller's own firm's): one live draft, before the
  -- job's final invoice (main's per-job issue lock orders the two), then the number from the firm's run. RLS checks the
  -- finished row (firm key, a visible job), and the FK binds it to the exact draft.
  CREATE OR REPLACE FUNCTION app.v2_stage_invoice_issue_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text || ':' || NEW.job_id::text, 130));
    IF EXISTS (SELECT FROM app.customer_invoice i WHERE (i.tenant_id, i.job_id) = (NEW.tenant_id, NEW.job_id)) THEN
      RAISE EXCEPTION 'STAGE_INVOICE_AFTER_FINAL' USING ERRCODE = '23514';
    END IF;
    PERFORM app.v2_stage_draft_lock(NEW.tenant_id, NEW.job_id, NEW.quote_revision_id, NEW.stage_index, NEW.draft_no);
    IF NOT EXISTS (SELECT FROM app.v2_stage_invoice_draft d
        WHERE (d.tenant_id, d.job_id, d.quote_revision_id, d.stage_index, d.draft_no, d.amount_pence)
          = (NEW.tenant_id, NEW.job_id, NEW.quote_revision_id, NEW.stage_index, NEW.draft_no, NEW.net_pence))
      OR EXISTS (SELECT FROM app.v2_stage_invoice_draft_withdrawal w
        WHERE (w.tenant_id, w.job_id, w.quote_revision_id, w.stage_index, w.draft_no)
          = (NEW.tenant_id, NEW.job_id, NEW.quote_revision_id, NEW.stage_index, NEW.draft_no)) THEN
      RAISE EXCEPTION 'STAGE_DRAFT_NOT_LIVE' USING ERRCODE = '23514';
    END IF;
    -- Codex P1: a direct insert can't skip the controls. The row needs this command's VAT checklist (same number,
    -- registration, request digest and builder) against a registered revision with that number, and an approved,
    -- unrevoked, unexpired authorization of this exact issue (its digest, draft and total).
    IF NOT EXISTS (SELECT FROM app.v2_invoice_vat_checklist c JOIN app.v2_firm_vat_registration g
          ON (g.tenant_id, g.firm_key, g.revision) = (c.tenant_id, c.firm_key, c.registration_revision)
        WHERE (c.tenant_id, c.job_id, c.issue_command_id) = (NEW.tenant_id, NEW.job_id, NEW.command_id)
          AND c.firm_key = NEW.firm_key AND c.vat_number = NEW.vat_number AND c.registration_revision = NEW.registration_revision
          AND c.issue_digest = NEW.request_digest::text AND c.actor_membership_id = NEW.actor_membership_id
          AND g.registered AND g.vat_number = NEW.vat_number) THEN
      RAISE EXCEPTION 'STAGE_INVOICE_UNAUTHORIZED' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT FROM app.action_authorization a
        JOIN app.decision x ON (x.tenant_id, x.id) = (a.tenant_id, a.decision_id)
        JOIN app.decision_resolution r ON (r.tenant_id, r.id) = (a.tenant_id, a.resolution_id)
        WHERE (a.tenant_id, a.id) = (NEW.tenant_id, NEW.authorization_id) AND a.action_type = 'v2_stage_invoice.issue'
          AND x.subject_type = 'job' AND x.subject_ref = NEW.job_id::text AND r.resolution = 'approved'
          AND r.actor_membership_id = a.actor_membership_id
          AND a.content_hash = NEW.request_digest AND a.aggregate_revision = NEW.draft_no
          AND a.amount_pence = NEW.total_pence AND a.currency = 'GBP' AND a.policy_version = 'candidate_m1_standard_v1'
          AND a.revoked_at IS NULL AND a.expires_at > clock_timestamp()) THEN
      RAISE EXCEPTION 'STAGE_INVOICE_UNAUTHORIZED' USING ERRCODE = '42501';
    END IF;
    NEW.invoice_number := app.v2_stage_invoice_number(NEW.id);
    RETURN NEW;
  END
  $fn$;
  DROP TRIGGER IF EXISTS v2_stage_invoice_issue_guard ON app.v2_stage_invoice;
  CREATE TRIGGER v2_stage_invoice_issue_guard BEFORE INSERT ON app.v2_stage_invoice
    FOR EACH ROW EXECUTE FUNCTION app.v2_stage_invoice_issue_guard();

  -- RLS: each table is the bound firm's own (RESTRICTIVE firm key), and the stage invoice also needs a job the
  -- runtime can see. Runtime reads and inserts; it never updates or deletes.
  ALTER TABLE app.v2_stage_invoice ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_stage_invoice FORCE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_stage_invoice_payment ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_stage_invoice_payment FORCE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_stage_invoice_payment_reversal ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_stage_invoice_payment_reversal FORCE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_final_invoice_deduction ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_final_invoice_deduction FORCE ROW LEVEL SECURITY;

  DROP POLICY IF EXISTS v2_stage_invoice_runtime ON app.v2_stage_invoice;
  CREATE POLICY v2_stage_invoice_runtime ON app.v2_stage_invoice FOR ALL TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key())
      AND EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_stage_invoice.tenant_id, v2_stage_invoice.job_id)))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key())
      AND EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_stage_invoice.tenant_id, v2_stage_invoice.job_id)));
  DROP POLICY IF EXISTS v2_stage_invoice_payment_runtime ON app.v2_stage_invoice_payment;
  CREATE POLICY v2_stage_invoice_payment_runtime ON app.v2_stage_invoice_payment FOR ALL TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  DROP POLICY IF EXISTS v2_stage_invoice_payment_reversal_runtime ON app.v2_stage_invoice_payment_reversal;
  CREATE POLICY v2_stage_invoice_payment_reversal_runtime ON app.v2_stage_invoice_payment_reversal FOR ALL TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  DROP POLICY IF EXISTS v2_final_invoice_deduction_runtime ON app.v2_final_invoice_deduction;
  CREATE POLICY v2_final_invoice_deduction_runtime ON app.v2_final_invoice_deduction FOR SELECT TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  -- The deduction writer runs as the owner inside main's final invoice issue, for the bound firm only.
  DROP POLICY IF EXISTS v2_final_invoice_deduction_owner ON app.v2_final_invoice_deduction;
  CREATE POLICY v2_final_invoice_deduction_owner ON app.v2_final_invoice_deduction FOR ALL TO jobguard_migration
    USING (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid AND firm_key = app.current_firm_profile_key())
    WITH CHECK (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid AND firm_key = app.current_firm_profile_key());
  DROP POLICY IF EXISTS v2_stage_invoice_owner ON app.v2_stage_invoice;
  CREATE POLICY v2_stage_invoice_owner ON app.v2_stage_invoice FOR SELECT TO jobguard_migration
    USING (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid AND firm_key = app.current_firm_profile_key());
  DO $policies$
  DECLARE relation text;
  BEGIN
    FOREACH relation IN ARRAY ARRAY['app.v2_stage_invoice', 'app.v2_stage_invoice_payment',
      'app.v2_stage_invoice_payment_reversal', 'app.v2_final_invoice_deduction'] LOOP
      EXECUTE format('DROP POLICY IF EXISTS v2_practice_firm ON %s', relation);
      EXECUTE format('DROP TRIGGER IF EXISTS v2_stage_invoice_immutable ON %s', relation);
      EXECUTE format('CREATE TRIGGER v2_stage_invoice_immutable BEFORE UPDATE OR DELETE ON %s
        FOR EACH ROW EXECUTE FUNCTION app.v2_stage_invoice_immutable()', relation);
      EXECUTE format('REVOKE ALL ON %s FROM PUBLIC, jobguard_identity, jobguard_worker, jobguard_shadow, jobguard_infrastructure', relation);
    END LOOP;
  END
  $policies$;
  -- The firm lock (2106's job-bound shape, as the guard checks it): each job-bound row needs a job the session's firm
  -- can see, and a reversal a payment it can see. The runtime policies above also key every row by the bound firm.
  CREATE POLICY v2_practice_firm ON app.v2_stage_invoice AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_stage_invoice.tenant_id, v2_stage_invoice.job_id)));
  CREATE POLICY v2_practice_firm ON app.v2_stage_invoice_payment AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j
      WHERE (j.tenant_id, j.id) = (v2_stage_invoice_payment.tenant_id, v2_stage_invoice_payment.job_id)));
  CREATE POLICY v2_practice_firm ON app.v2_final_invoice_deduction AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j
      WHERE (j.tenant_id, j.id) = (v2_final_invoice_deduction.tenant_id, v2_final_invoice_deduction.job_id)));
  CREATE POLICY v2_practice_firm ON app.v2_stage_invoice_payment_reversal AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.v2_stage_invoice_payment p
      WHERE (p.tenant_id, p.id) = (v2_stage_invoice_payment_reversal.tenant_id, v2_stage_invoice_payment_reversal.payment_id)));
  GRANT SELECT, INSERT ON app.v2_stage_invoice, app.v2_stage_invoice_payment, app.v2_stage_invoice_payment_reversal
    TO jobguard_runtime;
  GRANT SELECT ON app.v2_final_invoice_deduction TO jobguard_runtime;

  -- Inside main's final invoice issue (2222's V2 routine, one added line): every issued stage invoice of the job is
  -- deducted, with its number, net and VAT copied from its row. A supplementary invoice deducts nothing.
  CREATE OR REPLACE FUNCTION app.v2_record_final_deductions(t uuid, p_job uuid, p_invoice uuid, p_kind text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE firm text := app.current_firm_profile_key();
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR p_kind IS DISTINCT FROM 'final' THEN RETURN; END IF;
    IF firm IS NULL OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    -- HOLD until Q149B: main's final-invoice PDF prints the full VAT, so with any stage invoice issued on the job the
    -- paper would charge that VAT twice. The final invoice is refused until the V2 PDF prints the deductions. A job
    -- with no stage invoices issues as before. Everything below is unreachable until Q149B removes this.
    IF EXISTS (SELECT FROM app.v2_stage_invoice s WHERE (s.tenant_id, s.job_id) = (t, p_job) AND s.firm_key = firm) THEN
      RAISE EXCEPTION 'V2_FINAL_DEDUCTIONS_PDF_PENDING' USING ERRCODE = '55000';
    END IF;
    INSERT INTO app.v2_final_invoice_deduction (tenant_id, firm_key, final_invoice_id, job_id, stage_invoice_id,
      stage_invoice_number, net_pence, tax_pence)
    SELECT s.tenant_id, s.firm_key, p_invoice, s.job_id, s.id, s.invoice_number, s.net_pence, s.tax_pence
    FROM app.v2_stage_invoice s WHERE (s.tenant_id, s.job_id) = (t, p_job) AND s.firm_key = firm;
    IF EXISTS (SELECT FROM app.customer_invoice i WHERE (i.tenant_id, i.id) = (t, p_invoice) AND (i.net_pence <
        (SELECT coalesce(sum(d.net_pence), 0) FROM app.v2_final_invoice_deduction d WHERE (d.tenant_id, d.final_invoice_id) = (t, p_invoice))
      OR i.tax_pence < (SELECT coalesce(sum(d.tax_pence), 0) FROM app.v2_final_invoice_deduction d WHERE (d.tenant_id, d.final_invoice_id) = (t, p_invoice)))) THEN
      RAISE EXCEPTION 'STAGE_INVOICES_EXCEED_FINAL' USING ERRCODE = '23514';
    END IF;
  END
  $fn$;
  ALTER FUNCTION app.v2_record_final_deductions(uuid, uuid, uuid, text) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_record_final_deductions(uuid, uuid, uuid, text) FROM PUBLIC;

  -- The final invoice records its deductions in its own transaction: 2308's V2 body with one added line.
  SELECT pg_get_functiondef('app.issue_lock_bound_customer_invoice(uuid,uuid,uuid,uuid,uuid,text,text,date,text)'::regprocedure)
    INTO body;
  IF position(deduction_line IN body) = 0 THEN -- already added: running 2316 twice changes nothing
    IF array_length(string_to_array(body, anchor), 1) <> 2 THEN
      RAISE EXCEPTION '2316: the result line must appear exactly once in the V2 final invoice routine';
    END IF;
    EXECUTE replace(body, anchor, deduction_line || anchor);
  END IF;
END
$v2$;
COMMIT;
