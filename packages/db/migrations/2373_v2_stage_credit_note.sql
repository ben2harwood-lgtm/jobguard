-- CREDIT-NOTE B (RED money, V2 only). A builder who made a mistake on an issued deposit or stage invoice corrects it
-- with a credit note. Main's credit notes (app.customer_credit_note) belong to main's final invoices, and a deposit or
-- stage invoice is a V2 row (2322), so a stage credit note is its own V2 row here, shaped like 2322's stage invoice:
-- - app.v2_stage_credit_note: insert-only, the firm's own (forced RLS, firm key, a job the firm can see), numbered from
--   the firm's one invoice number run (2308's allocator, kind 'credit', as 2372 numbers a final's credit note), inside
--   the issuing transaction, behind an approved authorization of this exact credit (AGENTS 5.3, as 2322's issue);
-- - a credit takes at most what is left on the stage invoice: its net, less earlier credits. Its VAT is main's credit
--   rule on the stage invoice's own VAT: half up on the cumulative credited net, and exactly what VAT is left for the
--   credit that reaches the full net. A stage invoice with no VAT number (2324) credits no VAT;
-- - a stage invoice can't be credited once the job has a final invoice (the final already took it off, copied at
--   issue). That credit goes on the final invoice instead (CREDIT-NOTE A). The job's issue lock orders the two;
-- - the final invoice takes off each stage invoice as it stands after its credit notes: 2322's deduction rows and
--   2323/2324's printed lines copy the net and VAT left. A stage invoice credited in full is not taken off at all;
-- - the pilot's frozen plain document (2366) may be a credit note of a stage invoice: same number, firm and amounts.
-- Main's databases are unchanged.
-- v2-after: 2322_v2_stage_invoice, 2323_v2_final_invoice_deductions_pdf, 2324_v2_no_vat_invoices, 2366_v2_pilot_invoice_document, 2368_v2_supplementary_invoice, 2372_v2_pilot_credit_note
BEGIN;

DO $v2$
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, as 2322.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_stage_invoice') IS NULL OR to_regclass('app.v2_pilot_invoice_document') IS NULL
    OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE TABLE IF NOT EXISTS app.v2_stage_credit_note (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    id uuid NOT NULL,
    job_id uuid NOT NULL,
    stage_invoice_id uuid NOT NULL,
    command_id uuid NOT NULL,
    request_digest char(64) NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
    credit_number text NOT NULL CHECK (credit_number ~ '^[A-Z0-9]{1,10}-[0-9]{1,9}$'),
    issued_on date NOT NULL CHECK (issued_on BETWEEN DATE '2000-01-01' AND DATE '2999-12-31'),
    reason varchar(240) NOT NULL CHECK (reason = btrim(reason) AND length(reason) BETWEEN 3 AND 240),
    -- The amounts taken off the stage invoice, as positive figures.
    net_pence bigint NOT NULL CHECK (net_pence > 0 AND net_pence <= 1000000000000),
    tax_pence bigint NOT NULL CHECK (tax_pence >= 0),
    total_pence bigint NOT NULL CHECK (total_pence = net_pence + tax_pence),
    actor_membership_id uuid NOT NULL,
    authorization_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, id),
    UNIQUE (tenant_id, command_id),
    UNIQUE (tenant_id, job_id, id),
    UNIQUE (tenant_id, authorization_id),
    -- One number run per firm (2344's rule): two firms with the same prefix never clash.
    UNIQUE (tenant_id, firm_key, credit_number),
    FOREIGN KEY (tenant_id, job_id, stage_invoice_id) REFERENCES app.v2_stage_invoice (tenant_id, job_id, id),
    FOREIGN KEY (tenant_id, authorization_id) REFERENCES app.action_authorization (tenant_id, id)
  );
  CREATE INDEX IF NOT EXISTS v2_stage_credit_note_stage ON app.v2_stage_credit_note (tenant_id, stage_invoice_id);

  -- The number comes only from inside the insert below (a trigger), never from a direct call, as 2322's stage number.
  CREATE OR REPLACE FUNCTION app.v2_stage_credit_number(p_document uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR pg_trigger_depth() < 1 OR p_document IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN app.v2_allocate_invoice_number(app.current_tenant(), 'credit', p_document);
  END
  $fn$;
  ALTER FUNCTION app.v2_stage_credit_number(uuid) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_stage_credit_number(uuid) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_stage_credit_number(uuid) TO jobguard_runtime;

  -- The builder's press of "Issue this credit note" creates and approves the Decision for this exact credit here, as
  -- 2322's v2_stage_invoice_approve does for an issue (runtime can't write approvals). Only for the firm's own issued
  -- stage invoice on this job, and a command not used yet. The insert's trigger checks the digest and total.
  -- Codex BC1/BA3 P1: the approval names the exact credit. Its content hash is this binding of the job, stage invoice,
  -- command, builder, net, VAT, reason and request digest; the insert trigger works it out again from the row, so an
  -- approval for one credit can't be spent on another (another stage, amount split, reason, command or builder).
  DROP FUNCTION IF EXISTS app.v2_stage_credit_approve(uuid, uuid, uuid, text, bigint);
  CREATE OR REPLACE FUNCTION app.v2_stage_credit_binding(p_job uuid, p_stage uuid, p_command uuid, p_actor uuid,
    p_net bigint, p_tax bigint, p_reason text, p_digest text) RETURNS text
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $fn$
    SELECT encode(sha256(convert_to(jsonb_build_array('v2-stage-credit.binding.v1', p_job, p_stage, p_command, p_actor,
      p_net::text, p_tax::text, p_reason, p_digest)::text, 'UTF8')), 'hex')
  $fn$;
  ALTER FUNCTION app.v2_stage_credit_binding(uuid, uuid, uuid, uuid, bigint, bigint, text, text) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_stage_credit_binding(uuid, uuid, uuid, uuid, bigint, bigint, text, text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_stage_credit_binding(uuid, uuid, uuid, uuid, bigint, bigint, text, text) TO jobguard_runtime;

  -- The builder is the one the bound session belongs to (2003's editor), never a figure the caller passes.
  CREATE OR REPLACE FUNCTION app.v2_stage_credit_approve(p_job uuid, p_stage uuid, p_command uuid, p_digest text,
    p_net bigint, p_tax bigint, p_reason text, p_credential_digest text)
  RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    t uuid := app.current_tenant();
    firm text := app.current_firm_profile_key();
    actor uuid;
    p_total bigint := p_net + p_tax;
    decision_id uuid := gen_random_uuid(); resolution_id uuid := gen_random_uuid(); authorization_id uuid := gen_random_uuid();
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR firm IS NULL OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid
      OR p_job IS NULL OR p_stage IS NULL OR p_command IS NULL OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$'
      OR p_net IS NULL OR p_net <= 0 OR p_tax IS NULL OR p_tax < 0 OR p_reason IS NULL OR p_credential_digest IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    actor := app.v2_work_plan_editor(p_credential_digest);
    IF actor IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT FROM app.v2_stage_invoice s WHERE (s.tenant_id, s.job_id, s.id) = (t, p_job, p_stage) AND s.firm_key = firm)
      OR EXISTS (SELECT FROM app.v2_stage_credit_note c WHERE c.tenant_id = t AND c.command_id = p_command) THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    INSERT INTO app.decision (id, tenant_id, subject_type, subject_ref, action_type)
      VALUES (decision_id, t, 'job', p_job::text, 'v2_stage_credit.issue');
    INSERT INTO app.decision_resolution (id, tenant_id, decision_id, resolution, actor_membership_id)
      VALUES (resolution_id, t, decision_id, 'approved', 'd1500000-0000-4000-8000-000000000003'::uuid);
    INSERT INTO app.action_authorization (id, tenant_id, decision_id, resolution_id, actor_membership_id, action_type, recipient,
      content_hash, aggregate_revision, amount_pence, currency, policy_version, expires_at)
    VALUES (authorization_id, t, decision_id, resolution_id, 'd1500000-0000-4000-8000-000000000003'::uuid, 'v2_stage_credit.issue', NULL,
      app.v2_stage_credit_binding(p_job, p_stage, p_command, actor, p_net, p_tax, p_reason, p_digest), 1, p_total, 'GBP',
      'candidate_m1_standard_v1', transaction_timestamp() + interval '5 minutes');
    RETURN authorization_id;
  END
  $fn$;
  ALTER FUNCTION app.v2_stage_credit_approve(uuid, uuid, uuid, text, bigint, bigint, text, text) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_stage_credit_approve(uuid, uuid, uuid, text, bigint, bigint, text, text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_stage_credit_approve(uuid, uuid, uuid, text, bigint, bigint, text, text) TO jobguard_runtime;

  -- The credit itself, as the caller (every read is the caller's own firm's): before the job's final invoice, within
  -- what is left on the stage invoice, at the VAT the rule gives, with its approval; then the number from the run.
  CREATE OR REPLACE FUNCTION app.v2_stage_credit_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    s app.v2_stage_invoice;
    done_net bigint; done_tax bigint; done_count integer; cum_net bigint; want_tax bigint;
  BEGIN
    -- The job's issue lock (2322, and main's final issue): a credit and the final invoice never cross.
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text || ':' || NEW.job_id::text, 130));
    IF EXISTS (SELECT FROM app.customer_invoice i WHERE (i.tenant_id, i.job_id) = (NEW.tenant_id, NEW.job_id)) THEN
      RAISE EXCEPTION 'STAGE_CREDIT_AFTER_FINAL' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO s FROM app.v2_stage_invoice x WHERE (x.tenant_id, x.job_id, x.id) = (NEW.tenant_id, NEW.job_id, NEW.stage_invoice_id);
    IF NOT FOUND OR s.firm_key IS DISTINCT FROM NEW.firm_key THEN
      RAISE EXCEPTION 'STAGE_INVOICE_NOT_FOUND' USING ERRCODE = '42501';
    END IF;
    SELECT coalesce(sum(c.net_pence), 0), coalesce(sum(c.tax_pence), 0), count(*) INTO done_net, done_tax, done_count
      FROM app.v2_stage_credit_note c WHERE (c.tenant_id, c.stage_invoice_id) = (NEW.tenant_id, NEW.stage_invoice_id);
    cum_net := done_net + NEW.net_pence;
    IF cum_net > s.net_pence THEN
      RAISE EXCEPTION 'CREDIT_EXCEEDS_AVAILABLE_AMOUNT' USING ERRCODE = '23514';
    END IF;
    -- At most 20 credit notes on one invoice, so the final invoice's copy can name them all (core's billed row): the
    -- 20th must take all that is left.
    IF done_count >= 20 OR (done_count = 19 AND cum_net <> s.net_pence) THEN
      RAISE EXCEPTION 'STAGE_CREDIT_LIMIT' USING ERRCODE = '23514';
    END IF;
    want_tax := CASE WHEN s.vat_number IS NULL THEN 0
      WHEN cum_net = s.net_pence THEN s.tax_pence - done_tax
      ELSE least(s.tax_pence, (cum_net * 2 + 5) / 10) - done_tax END;
    IF want_tax < 0 OR NEW.tax_pence IS DISTINCT FROM want_tax THEN
      RAISE EXCEPTION 'STAGE_CREDIT_VAT_CHANGED' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT FROM app.action_authorization a
        JOIN app.decision x ON (x.tenant_id, x.id) = (a.tenant_id, a.decision_id)
        JOIN app.decision_resolution r ON (r.tenant_id, r.id) = (a.tenant_id, a.resolution_id)
        WHERE (a.tenant_id, a.id) = (NEW.tenant_id, NEW.authorization_id) AND a.action_type = 'v2_stage_credit.issue'
          AND x.subject_type = 'job' AND x.subject_ref = NEW.job_id::text AND r.resolution = 'approved'
          AND r.actor_membership_id = a.actor_membership_id
          AND a.content_hash = app.v2_stage_credit_binding(NEW.job_id, NEW.stage_invoice_id, NEW.command_id,
            NEW.actor_membership_id, NEW.net_pence, NEW.tax_pence, NEW.reason, NEW.request_digest) AND a.aggregate_revision = 1
          AND a.amount_pence = NEW.total_pence AND a.currency = 'GBP' AND a.policy_version = 'candidate_m1_standard_v1'
          AND a.revoked_at IS NULL AND a.expires_at > clock_timestamp()) THEN
      RAISE EXCEPTION 'STAGE_CREDIT_UNAUTHORIZED' USING ERRCODE = '42501';
    END IF;
    NEW.issued_on := (clock_timestamp() AT TIME ZONE 'Europe/London')::date;
    NEW.credit_number := app.v2_stage_credit_number(NEW.id);
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_stage_credit_guard() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_stage_credit_guard ON app.v2_stage_credit_note;
  CREATE TRIGGER v2_stage_credit_guard BEFORE INSERT ON app.v2_stage_credit_note
    FOR EACH ROW EXECUTE FUNCTION app.v2_stage_credit_guard();

  -- RLS as 2322: the bound firm's own rows on a job the runtime can see; runtime reads and inserts, never changes.
  ALTER TABLE app.v2_stage_credit_note ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_stage_credit_note FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_stage_credit_note_runtime ON app.v2_stage_credit_note;
  CREATE POLICY v2_stage_credit_note_runtime ON app.v2_stage_credit_note FOR ALL TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  -- The deduction writer and the final invoice's printed lines run as the owner, for the bound firm only.
  DROP POLICY IF EXISTS v2_stage_credit_note_owner ON app.v2_stage_credit_note;
  CREATE POLICY v2_stage_credit_note_owner ON app.v2_stage_credit_note FOR SELECT TO jobguard_migration
    USING (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid AND firm_key = app.current_firm_profile_key());
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_stage_credit_note;
  CREATE POLICY v2_practice_firm ON app.v2_stage_credit_note AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_stage_credit_note.tenant_id, v2_stage_credit_note.job_id)));
  DROP TRIGGER IF EXISTS v2_stage_invoice_immutable ON app.v2_stage_credit_note;
  CREATE TRIGGER v2_stage_invoice_immutable BEFORE UPDATE OR DELETE ON app.v2_stage_credit_note
    FOR EACH ROW EXECUTE FUNCTION app.v2_stage_invoice_immutable();
  REVOKE ALL ON app.v2_stage_credit_note FROM PUBLIC, jobguard_identity, jobguard_worker, jobguard_shadow, jobguard_infrastructure;
  GRANT SELECT, INSERT ON app.v2_stage_credit_note TO jobguard_runtime;

  -- 2323's deduction writer: each stage invoice is taken off as it stands after its credit notes (net and VAT left),
  -- and one credited in full is not taken off. A supplementary invoice deducts nothing.
  CREATE OR REPLACE FUNCTION app.v2_record_final_deductions(t uuid, p_job uuid, p_invoice uuid, p_kind text) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE firm text := app.current_firm_profile_key();
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR p_kind IS DISTINCT FROM 'final' THEN RETURN; END IF;
    IF firm IS NULL OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    INSERT INTO app.v2_final_invoice_deduction (tenant_id, firm_key, final_invoice_id, job_id, stage_invoice_id,
      stage_invoice_number, net_pence, tax_pence)
    SELECT s.tenant_id, s.firm_key, p_invoice, s.job_id, s.id, s.invoice_number, s.net_pence - c.net, s.tax_pence - c.tax
    FROM app.v2_stage_invoice s
    CROSS JOIN LATERAL (SELECT coalesce(sum(x.net_pence), 0) AS net, coalesce(sum(x.tax_pence), 0) AS tax
      FROM app.v2_stage_credit_note x WHERE (x.tenant_id, x.stage_invoice_id) = (s.tenant_id, s.id) AND x.firm_key = firm) c
    WHERE (s.tenant_id, s.job_id) = (t, p_job) AND s.firm_key = firm AND s.net_pence - c.net > 0;
  END
  $fn$;
  ALTER FUNCTION app.v2_record_final_deductions(uuid, uuid, uuid, text) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_record_final_deductions(uuid, uuid, uuid, text) FROM PUBLIC;

  -- 2324's printed deduction lines, on the same figures: what is left of each stage invoice after its credit notes,
  -- naming them, and none for one credited in full.
  CREATE OR REPLACE FUNCTION app.v2_final_deduction_text(t uuid, p_job uuid, p_kind text, p_net bigint, p_tax bigint)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    firm text := app.current_firm_profile_key();
    less_net bigint;
    less_tax bigint;
    any_vat boolean;
    lines text;
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR p_kind IS DISTINCT FROM 'final' THEN RETURN ''; END IF;
    IF firm IS NULL OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(t::text || ':' || p_job::text, 130));
    SELECT coalesce(sum(s.net_pence - c.net), 0), coalesce(sum(s.tax_pence - c.tax), 0), coalesce(bool_or(s.vat_number IS NOT NULL), false),
      string_agg('Less stage invoice ' || s.invoice_number
        || CASE WHEN c.numbers IS NULL THEN '' ELSE ' after credit note ' || c.numbers END
        || ': Net GBP: ' || to_char((s.net_pence - c.net)::numeric / 100, 'FM999999999990.00')
        || CASE WHEN s.vat_number IS NULL THEN '' ELSE ' | VAT GBP: '
          || to_char((s.tax_pence - c.tax)::numeric / 100, 'FM999999999990.00') END, chr(10) ORDER BY s.issued_on, s.invoice_number)
    INTO less_net, less_tax, any_vat, lines
    FROM app.v2_stage_invoice s
    CROSS JOIN LATERAL (SELECT coalesce(sum(x.net_pence), 0) AS net, coalesce(sum(x.tax_pence), 0) AS tax,
        string_agg(x.credit_number, ', ' ORDER BY x.created_at, x.credit_number) AS numbers
      FROM app.v2_stage_credit_note x WHERE (x.tenant_id, x.stage_invoice_id) = (s.tenant_id, s.id) AND x.firm_key = firm) c
    WHERE (s.tenant_id, s.job_id) = (t, p_job) AND s.firm_key = firm AND s.net_pence - c.net > 0;
    IF lines IS NULL THEN RETURN ''; END IF;
    IF less_net > p_net OR less_tax > p_tax THEN
      RAISE EXCEPTION 'STAGE_INVOICES_EXCEED_FINAL' USING ERRCODE = '23514';
    END IF;
    RETURN lines || chr(10)
      || 'Now due Net GBP: ' || to_char((p_net - less_net)::numeric / 100, 'FM999999999990.00') || chr(10)
      || CASE WHEN any_vat OR p_tax <> 0 THEN 'Now due VAT GBP: ' || to_char((p_tax - less_tax)::numeric / 100, 'FM999999999990.00') || chr(10) ELSE '' END
      || 'Now due Total GBP: ' || to_char((p_net + p_tax - less_net - less_tax)::numeric / 100, 'FM999999999990.00')
      || chr(10);
  END
  $fn$;
  ALTER FUNCTION app.v2_final_deduction_text(uuid, uuid, text, bigint, bigint) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_final_deduction_text(uuid, uuid, text, bigint, bigint) FROM PUBLIC;

  -- 2372's document rule, with one more kind of credit note: a stage credit of the job, same number, firm and amounts.
  CREATE OR REPLACE FUNCTION app.v2_pilot_invoice_document_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    -- 2366/2368's rule (outside review): version, kind and number are the document's own, and so is every amount in it
    -- (2366's app.v2_pilot_invoice_money_ok). A credit note's copy shows the credit's amounts as positives.
    IF NEW.firm_key IS DISTINCT FROM app.current_firm_profile_key()
      OR NOT coalesce(jsonb_typeof(NEW.document) = 'object' AND NEW.document->>'version' = 'pilot-invoice.v1'
        AND NEW.document->>'kind' = NEW.invoice_kind AND NEW.document->>'number' = NEW.invoice_number, false)
      OR (CASE WHEN NEW.invoice_kind IN ('final', 'supplementary')
      THEN NOT EXISTS (SELECT FROM app.customer_invoice i WHERE (i.tenant_id, i.job_id, i.id, i.invoice_number)
        = (NEW.tenant_id, NEW.job_id, NEW.invoice_id, NEW.invoice_number) AND app.v2_pilot_invoice_money_ok(NEW.document,
        i.net_pence, i.tax_pence, i.total_pence, (SELECT coalesce(jsonb_agg(jsonb_build_object('number', x.stage_invoice_number,
          'netPence', x.net_pence, 'taxPence', x.tax_pence)), '[]') FROM app.v2_final_invoice_deduction x
          WHERE (x.tenant_id, x.job_id, x.final_invoice_id) = (i.tenant_id, i.job_id, i.id)))
        -- 2368's line rule (repair delta, A8.9): each line is the invoice's own line, in order.
        AND app.v2_pilot_invoice_lines_ok(NEW.document, CASE WHEN NEW.invoice_kind = 'final'
          THEN (SELECT coalesce(jsonb_agg(jsonb_build_array(f.description, f.net_pence) ORDER BY f.line_kind, f.ordinal, f.id), '[]')
            FROM app.final_account_line f
            WHERE (f.tenant_id, f.job_id, f.final_account_revision_id) = (i.tenant_id, i.job_id, i.final_account_revision_id))
          ELSE (SELECT coalesce(jsonb_agg(jsonb_build_array(f.description, b.net_pence) ORDER BY f.line_kind, f.ordinal, f.id), '[]')
            FROM app.final_account_invoiced_line b JOIN app.final_account_line f
              ON (f.tenant_id, f.job_id, f.id) = (b.tenant_id, b.job_id, b.final_account_line_id)
            WHERE (b.tenant_id, b.job_id, b.invoice_id) = (i.tenant_id, i.job_id, i.id)) END))
      WHEN NEW.invoice_kind = 'credit'
      THEN NOT EXISTS (SELECT FROM app.customer_credit_note c WHERE (c.tenant_id, c.job_id, c.id, c.credit_number, c.v2_firm_key)
        = (NEW.tenant_id, NEW.job_id, NEW.invoice_id, NEW.invoice_number, NEW.firm_key)
        AND app.v2_pilot_invoice_money_ok(NEW.document, -c.net_pence, -c.tax_pence, -c.total_pence, '[]')
        AND app.v2_pilot_invoice_lines_ok(NEW.document, jsonb_build_array(jsonb_build_array(NULL, -c.net_pence))))
        -- 2373: or a credit note of one of the job's deposit or stage invoices.
        AND NOT EXISTS (SELECT FROM app.v2_stage_credit_note c WHERE (c.tenant_id, c.job_id, c.id, c.credit_number, c.firm_key)
        = (NEW.tenant_id, NEW.job_id, NEW.invoice_id, NEW.invoice_number, NEW.firm_key)
        AND app.v2_pilot_invoice_money_ok(NEW.document, c.net_pence, c.tax_pence, c.total_pence, '[]')
        AND app.v2_pilot_invoice_lines_ok(NEW.document, jsonb_build_array(jsonb_build_array(NULL, c.net_pence))))
      ELSE NOT EXISTS (SELECT FROM app.v2_stage_invoice s WHERE (s.tenant_id, s.job_id, s.id, s.invoice_number, s.firm_key)
        = (NEW.tenant_id, NEW.job_id, NEW.invoice_id, NEW.invoice_number, NEW.firm_key)
        AND app.v2_pilot_invoice_money_ok(NEW.document, s.net_pence, s.tax_pence, s.total_pence, '[]')
        AND app.v2_pilot_invoice_lines_ok(NEW.document, jsonb_build_array(jsonb_build_array(NULL, s.net_pence)))) END) THEN
      RAISE EXCEPTION 'PILOT_INVOICE_DOCUMENT_REFUSED' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_invoice_document_guard() FROM PUBLIC;
END
$v2$;
COMMIT;
