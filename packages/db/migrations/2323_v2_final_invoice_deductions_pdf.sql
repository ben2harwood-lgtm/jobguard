-- Q149B / V2-K5B-2 final invoice deductions on the paper (RED money). The final invoice's PDF is built inside 2222's
-- V2 copy of app.issue_lock_bound_customer_invoice from its artifact text. After its full Net/VAT/Total lines, one added
-- call prints each issued stage invoice of the job (number, net and VAT copied from the stage invoice row, never
-- recomputed) and the net, VAT and total now due. The same rows are recorded in app.v2_final_invoice_deduction by
-- 2322's line, in the same transaction and under the same job lock, so the paper and the record can't differ.
-- This lifts 2322's V2_FINAL_DEDUCTIONS_PDF_PENDING hold. Main's PDF code and main's tables are unchanged; on main's
-- databases nothing happens.
-- v2-after: 2322_v2_stage_invoice
BEGIN;

DO $v2$
DECLARE
  body text;
  anchor constant text := E'''Total GBP: ''||to_char(gross::numeric/100,''FM999999999990.00'')||chr(10)||';
  pdf_line constant text := E'\n  app.v2_final_deduction_text(p_tenant,p_job,p_kind,net,tax)||';
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, after 2322.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_final_invoice_deduction') IS NULL
    OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  -- The deduction lines for the final invoice's paper. Under the job's stage invoice lock (2322's issue guard takes the
  -- same key), so no stage invoice can be issued between the paper and the record; once the final invoice commits, the
  -- guard refuses any later stage invoice. Stage invoices that would take more than the final invoice's full net or
  -- VAT are refused, never printed as a negative amount due.
  CREATE OR REPLACE FUNCTION app.v2_final_deduction_text(t uuid, p_job uuid, p_kind text, p_net bigint, p_tax bigint)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    firm text := app.current_firm_profile_key();
    less_net bigint;
    less_tax bigint;
    lines text;
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR p_kind IS DISTINCT FROM 'final' THEN RETURN ''; END IF;
    IF firm IS NULL OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(t::text || ':' || p_job::text, 130));
    SELECT coalesce(sum(s.net_pence), 0), coalesce(sum(s.tax_pence), 0),
      string_agg('Less stage invoice ' || s.invoice_number || ': Net GBP: '
        || to_char(s.net_pence::numeric / 100, 'FM999999999990.00') || ' | VAT GBP: '
        || to_char(s.tax_pence::numeric / 100, 'FM999999999990.00'), chr(10) ORDER BY s.issued_on, s.invoice_number)
    INTO less_net, less_tax, lines
    FROM app.v2_stage_invoice s WHERE (s.tenant_id, s.job_id) = (t, p_job) AND s.firm_key = firm;
    IF lines IS NULL THEN RETURN ''; END IF;
    IF less_net > p_net OR less_tax > p_tax THEN
      RAISE EXCEPTION 'STAGE_INVOICES_EXCEED_FINAL' USING ERRCODE = '23514';
    END IF;
    RETURN lines || chr(10)
      || 'Now due Net GBP: ' || to_char((p_net - less_net)::numeric / 100, 'FM999999999990.00') || chr(10)
      || 'Now due VAT GBP: ' || to_char((p_tax - less_tax)::numeric / 100, 'FM999999999990.00') || chr(10)
      || 'Now due Total GBP: ' || to_char((p_net + p_tax - less_net - less_tax)::numeric / 100, 'FM999999999990.00')
      || chr(10);
  END
  $fn$;
  ALTER FUNCTION app.v2_final_deduction_text(uuid, uuid, text, bigint, bigint) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_final_deduction_text(uuid, uuid, text, bigint, bigint) FROM PUBLIC;

  -- 2322's recorder without its hold: the same stage invoices the paper printed, copied beside the final invoice.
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
    SELECT s.tenant_id, s.firm_key, p_invoice, s.job_id, s.id, s.invoice_number, s.net_pence, s.tax_pence
    FROM app.v2_stage_invoice s WHERE (s.tenant_id, s.job_id) = (t, p_job) AND s.firm_key = firm;
  END
  $fn$;
  ALTER FUNCTION app.v2_record_final_deductions(uuid, uuid, uuid, text) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_record_final_deductions(uuid, uuid, uuid, text) FROM PUBLIC;

  -- The paper: 2322's V2 body with one added line after the full Total.
  SELECT pg_get_functiondef('app.issue_lock_bound_customer_invoice(uuid,uuid,uuid,uuid,uuid,text,text,date,text)'::regprocedure)
    INTO body;
  IF position(pdf_line IN body) = 0 THEN -- already added: running 2323 twice changes nothing
    IF array_length(string_to_array(body, anchor), 1) <> 2 THEN
      RAISE EXCEPTION '2323: the Total line must appear exactly once in the V2 final invoice routine';
    END IF;
    EXECUTE replace(body, anchor, anchor || pdf_line);
  END IF;
END
$v2$;
COMMIT;
