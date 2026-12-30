-- CW-11c no-VAT quotes (RED money). A builder who has recorded "not VAT-registered" (Q133) now prices the quote without
-- VAT too (tax treatment not_vat_registered, tax 0), so the accepted quote, the final account and the final invoice all
-- carry the same net-only figures. Q152's 2324 zeroed the final invoice's VAT only *after* main's total check, because
-- the final account still carried 20% then. A no-VAT job's final account now has tax 0, so the no-VAT line moves to
-- just *before* that check: the check then compares the net-only invoice with the net-only final account, and a
-- mismatch in either direction (an invoice with VAT on a no-VAT account, or the reverse) is still refused.
-- A registered builder is unchanged: the moved line only acts when app.v2_invoice_no_vat is true.
-- Codex BA17: a job from before CW-11c can have a quote and locked final account priced with VAT and net-only invoices
-- (2324 kept it to one mode). Its final invoice is net only while its account still carries VAT, so for a no-VAT invoice
-- the check also accepts an account whose net is the invoice's net exactly and whose total is that net plus its VAT,
-- but only on a job none of whose accepted quotes carries CW-11c's "no VAT" mark (a CW-11c no-VAT job's account has tax 0).
-- Every other difference is still refused. Which jobs may be net only stays 2324's and the gate's rule, not this one.
-- On main's databases nothing happens.
-- v2-after: 2324_v2_no_vat_invoices
BEGIN;

DO $v2$
DECLARE
  body text;
  -- 2324's sequence: main's total check, then the no-VAT line.
  total_check constant text := E' IF p_kind=''final'' AND ROW(net,tax,gross) IS DISTINCT FROM ROW(final_row.net_pence,final_row.tax_pence,final_row.total_pence) THEN RAISE EXCEPTION ''FINAL_ACCOUNT_TOTAL_MISMATCH''; END IF;';
  no_vat constant text := E' IF app.v2_invoice_no_vat(p_tenant,p_job,p_command) THEN tax:=0; gross:=net; END IF;';
  after_check constant text := total_check || E'\n' || no_vat;
  -- The check after the move: the same, except that a no-VAT invoice also matches a pre-CW-11c account priced with VAT.
  moved_check constant text := E' IF p_kind=''final'' AND ROW(net,tax,gross) IS DISTINCT FROM ROW(final_row.net_pence,final_row.tax_pence,final_row.total_pence) AND NOT (tax=0 AND gross=net AND net=final_row.net_pence AND final_row.total_pence=final_row.net_pence+final_row.tax_pence AND app.v2_invoice_no_vat(p_tenant,p_job,p_command) AND NOT EXISTS (SELECT FROM app.quote_acceptance qa JOIN app.quote_document_version qd ON (qd.tenant_id,qd.job_id,qd.id)=(qa.tenant_id,qa.job_id,qa.document_id) WHERE (qa.tenant_id,qa.job_id)=(p_tenant,p_job) AND COALESCE((qd.snapshot->>''noVat'')::boolean,false))) THEN RAISE EXCEPTION ''FINAL_ACCOUNT_TOTAL_MISMATCH''; END IF;';
  before_check constant text := no_vat || E'\n' || moved_check;
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, after 2324.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regprocedure('app.v2_invoice_no_vat(uuid,uuid,uuid)') IS NULL
    OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  SELECT pg_get_functiondef('app.issue_lock_bound_customer_invoice(uuid,uuid,uuid,uuid,uuid,text,text,date,text)'::regprocedure)
    INTO body;
  IF position(before_check IN body) = 0 THEN -- already moved: running this twice changes nothing
    IF array_length(string_to_array(body, after_check), 1) <> 2 THEN
      RAISE EXCEPTION '2360: 2324''s total check and no-VAT line must appear together exactly once in the V2 final invoice routine';
    END IF;
    EXECUTE replace(body, after_check, before_check);
  END IF;
END
$v2$;
COMMIT;
