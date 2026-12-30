-- SUPP-INV (RED money, V2 only). An invoice for extra work agreed after the final invoice: the extras Final Check found
-- (or the builder logged late), approved at an exact price and added to the final account with "Update with approved
-- extras". Main's lock-bound issue routine already issues such an invoice (kind 'supplementary'): it bills only the
-- final account lines not yet invoiced, with its own VAT, and refuses a correction or removal. On V2 three things
-- stopped it, and this migration changes only those:
-- - the firm's single invoice number run (2308) numbered every invoice from that routine as 'final'. It now numbers
--   it as the invoice's own kind, so INV-1 is the final invoice and INV-2 the extras, from the same run;
-- - the run's number register and its allocator accept the kind 'supplementary';
-- - the pilot's frozen plain invoice (2366) may be a supplementary one, naming an invoice of the job in
--   app.customer_invoice like the final invoice.
-- A supplementary invoice deducts no stage invoices (2322/2323 already act only for 'final'), and keeps the job's one
-- VAT mode (2324 already checks every customer invoice). Nothing else in the routine changes. On main's databases
-- nothing happens.
-- v2-after: 2360_v2_no_vat_quotes, 2366_v2_pilot_invoice_document
BEGIN;

DO $v2$
DECLARE
  body text;
  final_number constant text := 'number:=app.v2_allocate_invoice_number(p_tenant,''final'',invoice_id);';
  kind_number constant text := 'number:=app.v2_allocate_invoice_number(p_tenant,p_kind,invoice_id);';
  rule_name text;
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, after 2366 (and so after 2308, 2322, 2324 and 2360).
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_invoice_number') IS NULL OR to_regclass('app.v2_pilot_invoice_document') IS NULL
    OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  -- The number register: one more document kind.
  FOR rule_name IN SELECT c.conname FROM pg_constraint c WHERE c.conrelid = 'app.v2_invoice_number'::regclass AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%document_kind%' AND c.conname <> 'v2_invoice_number_document_kind' LOOP
    EXECUTE format('ALTER TABLE app.v2_invoice_number DROP CONSTRAINT %I', rule_name);
  END LOOP;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.v2_invoice_number'::regclass AND conname = 'v2_invoice_number_document_kind') THEN
    ALTER TABLE app.v2_invoice_number ADD CONSTRAINT v2_invoice_number_document_kind
      CHECK (document_kind IN ('final', 'supplementary', 'stage', 'deposit', 'credit'));
  END IF;

  -- The allocator: 2308's body, with 'supplementary' among the kinds it numbers.
  SELECT pg_get_functiondef('app.v2_allocate_invoice_number(uuid,text,uuid)'::regprocedure) INTO body;
  IF position('''supplementary''' IN body) = 0 THEN
    IF array_length(string_to_array(body, 'kind NOT IN (''final'', ''stage'', ''deposit'', ''credit'')'), 1) <> 2 THEN
      RAISE EXCEPTION '2368: the allocator''s kind list must appear exactly once';
    END IF;
    EXECUTE replace(body, 'kind NOT IN (''final'', ''stage'', ''deposit'', ''credit'')',
      'kind NOT IN (''final'', ''supplementary'', ''stage'', ''deposit'', ''credit'')');
  END IF;

  -- The issue routine numbers an invoice as its own kind (main's routine already refuses any kind but these two).
  SELECT pg_get_functiondef('app.issue_lock_bound_customer_invoice(uuid,uuid,uuid,uuid,uuid,text,text,date,text)'::regprocedure)
    INTO body;
  IF position(kind_number IN body) = 0 THEN
    IF array_length(string_to_array(body, final_number), 1) <> 2 THEN
      RAISE EXCEPTION '2368: 2308''s number line must appear exactly once in the V2 issue routine';
    END IF;
    EXECUTE replace(body, final_number, kind_number);
  END IF;

  -- The pilot's frozen plain invoice: a supplementary invoice is an app.customer_invoice of the job, like the final one.
  FOR rule_name IN SELECT c.conname FROM pg_constraint c WHERE c.conrelid = 'app.v2_pilot_invoice_document'::regclass AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%invoice_kind = ANY%' AND c.conname <> 'v2_pilot_invoice_document_kind' LOOP
    EXECUTE format('ALTER TABLE app.v2_pilot_invoice_document DROP CONSTRAINT %I', rule_name);
  END LOOP;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.v2_pilot_invoice_document'::regclass AND conname = 'v2_pilot_invoice_document_kind') THEN
    ALTER TABLE app.v2_pilot_invoice_document ADD CONSTRAINT v2_pilot_invoice_document_kind
      CHECK (invoice_kind IN ('deposit', 'stage', 'final', 'supplementary'));
  END IF;
  CREATE OR REPLACE FUNCTION app.v2_pilot_invoice_document_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    -- 2366's rule (outside review), with the extras invoice beside the final one: the copy's version, kind and number
    -- must be the invoice's, and every amount in it the invoice's own (2366's app.v2_pilot_invoice_money_ok).
    IF NEW.firm_key IS DISTINCT FROM app.current_firm_profile_key()
      OR NOT coalesce(jsonb_typeof(NEW.document) = 'object' AND NEW.document->>'version' = 'pilot-invoice.v1'
        AND NEW.document->>'kind' = NEW.invoice_kind AND NEW.document->>'number' = NEW.invoice_number, false)
      OR (CASE WHEN NEW.invoice_kind IN ('final', 'supplementary')
      THEN NOT EXISTS (SELECT FROM app.customer_invoice i WHERE (i.tenant_id, i.job_id, i.id, i.invoice_number)
        = (NEW.tenant_id, NEW.job_id, NEW.invoice_id, NEW.invoice_number) AND app.v2_pilot_invoice_money_ok(NEW.document,
        i.net_pence, i.tax_pence, i.total_pence, (SELECT coalesce(jsonb_agg(jsonb_build_object('number', x.stage_invoice_number,
          'netPence', x.net_pence, 'taxPence', x.tax_pence)), '[]') FROM app.v2_final_invoice_deduction x
          WHERE (x.tenant_id, x.job_id, x.final_invoice_id) = (i.tenant_id, i.job_id, i.id)))
        -- Repair delta (26 Dec, A8.9): each line is the invoice's own line, in order: the final account's lines for a final
        -- invoice, the lines it billed for an extras invoice (2366's app.v2_pilot_invoice_lines_ok).
        AND app.v2_pilot_invoice_lines_ok(NEW.document, CASE WHEN NEW.invoice_kind = 'final'
          THEN (SELECT coalesce(jsonb_agg(jsonb_build_array(f.description, f.net_pence) ORDER BY f.line_kind, f.ordinal, f.id), '[]')
            FROM app.final_account_line f
            WHERE (f.tenant_id, f.job_id, f.final_account_revision_id) = (i.tenant_id, i.job_id, i.final_account_revision_id))
          ELSE (SELECT coalesce(jsonb_agg(jsonb_build_array(f.description, b.net_pence) ORDER BY f.line_kind, f.ordinal, f.id), '[]')
            FROM app.final_account_invoiced_line b JOIN app.final_account_line f
              ON (f.tenant_id, f.job_id, f.id) = (b.tenant_id, b.job_id, b.final_account_line_id)
            WHERE (b.tenant_id, b.job_id, b.invoice_id) = (i.tenant_id, i.job_id, i.id)) END))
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
