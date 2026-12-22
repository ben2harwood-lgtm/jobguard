-- Q152 no-VAT invoices (RED money). A builder who has recorded "not VAT-registered" (Q133's registration) issues
-- deposit, stage and final invoices net only: no VAT figure, no VAT number, VAT 0 in every stored total, so the money
-- view, receipts, the accounts export ("No VAT") and the final invoice's deductions all read the same net-only sums.
-- The issue's checklist row is the record: its VAT number is NULL when the builder wasn't registered.
-- One job never mixes the two: an invoice whose VAT mode differs from an invoice already issued on the job is refused
-- (JOB_VAT_MODE_CHANGED), under the job's issue lock (130), so a builder who registers part-way through a job gets a
-- plain reason. Main's VAT rounding is unchanged everywhere: a registered builder's invoices are exactly as before.
-- On main's databases nothing happens.
-- v2-after: 2322_v2_stage_invoice, 2323_v2_final_invoice_deductions_pdf
BEGIN;

DO $v2$
DECLARE
  body text;
  -- The final invoice: after main's total check (still against the final account's full figures), a no-VAT issue
  -- charges net only. Its PDF then prints no VAT line.
  total_anchor constant text := E' IF p_kind=''final'' AND ROW(net,tax,gross) IS DISTINCT FROM ROW(final_row.net_pence,final_row.tax_pence,final_row.total_pence) THEN RAISE EXCEPTION ''FINAL_ACCOUNT_TOTAL_MISMATCH''; END IF;';
  no_vat_line constant text := E'\n IF app.v2_invoice_no_vat(p_tenant,p_job,p_command) THEN tax:=0; gross:=net; END IF;';
  vat_from constant text := E'''VAT GBP: ''||to_char(tax::numeric/100,''FM999999999990.00'')||chr(10)||';
  vat_to constant text := E'CASE WHEN tax=0 AND app.v2_invoice_no_vat(p_tenant,p_job,p_command) THEN '''' ELSE ''VAT GBP: ''||to_char(tax::numeric/100,''FM999999999990.00'')||chr(10) END||';
  rule_name text;
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, after 2323.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regprocedure('app.v2_final_deduction_text(uuid,uuid,text,bigint,bigint)') IS NULL
    OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  -- The checklist and the stage invoice keep NULL for "no VAT number" (the GB format check still applies to a number).
  ALTER TABLE app.v2_invoice_vat_checklist ALTER COLUMN vat_number DROP NOT NULL;
  ALTER TABLE app.v2_stage_invoice ALTER COLUMN vat_number DROP NOT NULL;
  -- 2322's rule "VAT is net / 5, half up" becomes: that, or 0 when there is no VAT number. Nothing else changes.
  FOR rule_name IN SELECT c.conname FROM pg_constraint c WHERE c.conrelid = 'app.v2_stage_invoice'::regclass
      AND c.contype = 'c' AND pg_get_constraintdef(c.oid) = 'CHECK ((tax_pence = (((net_pence * 2) + 5) / 10)))' LOOP
    EXECUTE format('ALTER TABLE app.v2_stage_invoice DROP CONSTRAINT %I', rule_name);
  END LOOP;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.v2_stage_invoice'::regclass AND conname = 'v2_stage_invoice_vat_rule') THEN
    ALTER TABLE app.v2_stage_invoice ADD CONSTRAINT v2_stage_invoice_vat_rule
      CHECK (tax_pence = CASE WHEN vat_number IS NULL THEN 0 ELSE (net_pence * 2 + 5) / 10 END);
  END IF;

  -- One VAT mode per job. Called with the job's issue lock (130) held, by the stage invoice trigger below and by the
  -- final invoice routine. Stage invoices carry their mode (a VAT number or none); a final or supplementary invoice of
  -- 3p or more with VAT 0 was issued without VAT (VAT on 3p or more is never 0).
  -- Not a definer: it runs as its callers (2324's definers and the issue routine, all owned by jobguard_migration),
  -- with the bound tenant's rows those callers already see.
  CREATE OR REPLACE FUNCTION app.v2_job_vat_mode(t uuid, p_job uuid, p_no_vat boolean) RETURNS void
  LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF current_database() <> 'jobguard_v2_local' THEN RETURN; END IF;
    IF EXISTS (SELECT FROM app.v2_stage_invoice s WHERE (s.tenant_id, s.job_id) = (t, p_job) AND (s.vat_number IS NULL) <> p_no_vat)
      OR EXISTS (SELECT FROM app.customer_invoice i WHERE (i.tenant_id, i.job_id) = (t, p_job) AND i.net_pence >= 3
        AND (i.tax_pence = 0) <> p_no_vat) THEN
      RAISE EXCEPTION 'JOB_VAT_MODE_CHANGED' USING ERRCODE = '23514';
    END IF;
  END
  $fn$;
  ALTER FUNCTION app.v2_job_vat_mode(uuid, uuid, boolean) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_job_vat_mode(uuid, uuid, boolean) FROM PUBLIC;

  -- Is this final invoice issue net only? Its checklist (Q133, written before the issue for this command and job by
  -- the bound firm) has no VAT number. No checklist: false here, and 2308's hold refuses the issue (gate required).
  -- The answer is checked against the job's other invoices on every call.
  CREATE OR REPLACE FUNCTION app.v2_invoice_no_vat(t uuid, p_job uuid, p_command uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    firm text := app.current_firm_profile_key();
    no_vat boolean;
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid
      OR firm IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    SELECT c.vat_number IS NULL INTO no_vat FROM app.v2_invoice_vat_checklist c
    WHERE (c.tenant_id, c.firm_key, c.job_id, c.issue_command_id) = (t, firm, p_job, p_command);
    IF no_vat IS NULL THEN RETURN false; END IF;
    PERFORM app.v2_job_vat_mode(t, p_job, no_vat);
    RETURN no_vat;
  END
  $fn$;
  ALTER FUNCTION app.v2_invoice_no_vat(uuid, uuid, uuid) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_invoice_no_vat(uuid, uuid, uuid) FROM PUBLIC;

  -- 2322's issue guard, now for both modes: a not-registered builder's row has no VAT number and no VAT, and its
  -- checklist and registration revision say so. Everything else is 2322's guard unchanged.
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
    -- registration, request digest and builder) against a registered revision with that number (or, Q152, a
    -- not-registered revision with no number and no VAT), and an approved,
    -- unrevoked, unexpired authorization of this exact issue (its digest, draft and total).
    IF NOT EXISTS (SELECT FROM app.v2_invoice_vat_checklist c JOIN app.v2_firm_vat_registration g
          ON (g.tenant_id, g.firm_key, g.revision) = (c.tenant_id, c.firm_key, c.registration_revision)
        WHERE (c.tenant_id, c.job_id, c.issue_command_id) = (NEW.tenant_id, NEW.job_id, NEW.command_id)
          AND c.firm_key = NEW.firm_key AND c.vat_number IS NOT DISTINCT FROM NEW.vat_number
          AND c.registration_revision = NEW.registration_revision
          AND c.issue_digest = NEW.request_digest::text AND c.actor_membership_id = NEW.actor_membership_id
          AND ((g.registered AND g.vat_number = NEW.vat_number)
            OR (NOT g.registered AND NEW.vat_number IS NULL AND NEW.tax_pence = 0))) THEN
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

  -- A stage or deposit invoice: after 2322's issue guard (same table, earlier trigger name, takes lock 130).
  CREATE OR REPLACE FUNCTION app.v2_stage_invoice_vat_mode() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text || ':' || NEW.job_id::text, 130));
    PERFORM app.v2_job_vat_mode(NEW.tenant_id, NEW.job_id, NEW.vat_number IS NULL);
    RETURN NEW;
  END
  $fn$;
  ALTER FUNCTION app.v2_stage_invoice_vat_mode() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_stage_invoice_vat_mode() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_stage_invoice_vat_mode ON app.v2_stage_invoice;
  CREATE TRIGGER v2_stage_invoice_vat_mode BEFORE INSERT ON app.v2_stage_invoice
    FOR EACH ROW EXECUTE FUNCTION app.v2_stage_invoice_vat_mode();

  -- 2308's in-transaction gate, now for both modes: the issue command's checklist must exist, and the firm's latest
  -- registration must still be what the checklist was given (registered with that number, or not registered).
  CREATE OR REPLACE FUNCTION app.v2_vat_gate_hold(t uuid, p_job uuid, p_command uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    firm text := app.current_firm_profile_key();
    given text;
    now_registered boolean;
    now_number text;
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid
      OR firm IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock_shared(hashtext('v2_firm_vat_registration:' || firm));
    SELECT c.vat_number INTO given FROM app.v2_invoice_vat_checklist c
    WHERE (c.tenant_id, c.firm_key, c.job_id, c.issue_command_id) = (t, firm, p_job, p_command);
    IF NOT FOUND THEN RAISE EXCEPTION 'V2_INVOICE_GATE_REQUIRED' USING ERRCODE = '42501'; END IF;
    SELECT r.registered, r.vat_number INTO now_registered, now_number FROM app.v2_firm_vat_registration r
    WHERE (r.tenant_id, r.firm_key) = (t, firm) ORDER BY r.revision DESC LIMIT 1;
    IF NOT FOUND OR now_registered IS DISTINCT FROM (given IS NOT NULL) OR now_number IS DISTINCT FROM given THEN
      RAISE EXCEPTION 'VAT_REGISTRATION_CHANGED' USING ERRCODE = '55000';
    END IF;
    -- 2308's check, kept in both modes: the job's saved customer and paying party, as they are now in this issuing
    -- transaction, must both be a person (CIS and the reverse charge are out of scope whether or not the firm charges VAT).
    IF NOT EXISTS (SELECT FROM app.job_party_current pc
        JOIN app.job_party_binding b ON (b.tenant_id, b.job_id, b.id) = (pc.tenant_id, pc.job_id, pc.binding_id)
        JOIN app.customer_revision c ON (c.tenant_id, c.id) = (b.tenant_id, b.customer_revision_id)
        JOIN app.customer_revision p ON (p.tenant_id, p.id) = (b.tenant_id, b.paying_party_revision_id)
      WHERE (pc.tenant_id, pc.job_id) = (t, p_job) AND c.payload->>'type' = 'person' AND p.payload->>'type' = 'person') THEN
      RAISE EXCEPTION 'VAT_BUSINESS_CUSTOMER' USING ERRCODE = '55000';
    END IF;
  END
  $fn$;
  ALTER FUNCTION app.v2_vat_gate_hold(uuid, uuid, uuid) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_vat_gate_hold(uuid, uuid, uuid) FROM PUBLIC;

  -- 2323's deduction lines: a stage invoice with no VAT number prints its net only, and with no VAT anywhere the
  -- "now due" lines print no VAT figure.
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
    SELECT coalesce(sum(s.net_pence), 0), coalesce(sum(s.tax_pence), 0), coalesce(bool_or(s.vat_number IS NOT NULL), false),
      string_agg('Less stage invoice ' || s.invoice_number || ': Net GBP: '
        || to_char(s.net_pence::numeric / 100, 'FM999999999990.00')
        || CASE WHEN s.vat_number IS NULL THEN '' ELSE ' | VAT GBP: '
          || to_char(s.tax_pence::numeric / 100, 'FM999999999990.00') END, chr(10) ORDER BY s.issued_on, s.invoice_number)
    INTO less_net, less_tax, any_vat, lines
    FROM app.v2_stage_invoice s WHERE (s.tenant_id, s.job_id) = (t, p_job) AND s.firm_key = firm;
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

  -- The final invoice: 2323's V2 body with the no-VAT line after the total check and the VAT line made conditional.
  SELECT pg_get_functiondef('app.issue_lock_bound_customer_invoice(uuid,uuid,uuid,uuid,uuid,text,text,date,text)'::regprocedure)
    INTO body;
  IF position(no_vat_line IN body) = 0 THEN -- already switched: running 2324 twice changes nothing
    IF array_length(string_to_array(body, total_anchor), 1) <> 2 THEN
      RAISE EXCEPTION '2324: main''s total check must appear exactly once in the V2 final invoice routine';
    END IF;
    IF array_length(string_to_array(body, vat_from), 1) <> 2 THEN
      RAISE EXCEPTION '2324: the VAT line must appear exactly once in the V2 final invoice routine';
    END IF;
    EXECUTE replace(replace(body, total_anchor, total_anchor || no_vat_line), vat_from, vat_to);
  END IF;
END
$v2$;
COMMIT;
