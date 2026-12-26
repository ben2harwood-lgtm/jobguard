-- PILOT-INVOICE (RED money, V2 only). In the pilot, the invoice a builder hands to their customer is a plain document:
-- their business name and address, their VAT number when registered, the person paying and the site, the invoice
-- number, invoice date and date of supply, the lines, VAT at 20% (or "No VAT" for a firm that isn't registered,
-- CW-11c), the totals, and on the final invoice the deposit and stage invoices already billed. It is frozen once, when
-- the invoice is issued, into this insert-only table, and the PDF is always rendered from that frozen copy. Main's
-- practice document (customer_invoice.pdf_bytes) and the stage invoice rows are unchanged; rehearsal never writes here.
-- The table is the bound firm's own (firm key), and each row also needs a job the session's firm can see (2106's
-- job-bound shape). Runtime reads and inserts; nobody updates or deletes. On main's databases nothing happens.
-- v2-after: 2324_v2_no_vat_invoices
BEGIN;

DO $v2$
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, after 2322 (stage invoices) and 2324 (no-VAT invoices).
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_stage_invoice') IS NULL OR to_regprocedure('app.v2_invoice_no_vat(uuid,uuid,uuid)') IS NULL
    OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE TABLE IF NOT EXISTS app.v2_pilot_invoice_document (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    job_id uuid NOT NULL,
    invoice_kind text NOT NULL CHECK (invoice_kind IN ('deposit', 'stage', 'final')),
    -- app.customer_invoice.id for the final invoice, app.v2_stage_invoice.id for a deposit or stage invoice.
    invoice_id uuid NOT NULL,
    invoice_number text NOT NULL CHECK (invoice_number ~ '^[A-Z0-9]{1,10}-[0-9]{1,9}$'),
    document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object' AND document->>'version' = 'pilot-invoice.v1'
      AND document->>'kind' = invoice_kind AND document->>'number' = invoice_number),
    document_sha256 char(64) NOT NULL CHECK (document_sha256 ~ '^[0-9a-f]{64}$'),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, invoice_id),
    -- Every pilot firm shares the pilot tenant and picks its own prefix, so a number is unique within its firm only
    -- (2344's rule for the number run, stage invoices and final invoices). Two firms may both issue INV-1.
    CONSTRAINT v2_pilot_invoice_document_firm_number_key UNIQUE (tenant_id, firm_key, invoice_number),
    UNIQUE (tenant_id, job_id, invoice_id)
  );
  -- A database that ran this file before the fix (a pilot scratch) had a tenant-wide number rule: swap it.
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.v2_pilot_invoice_document'::regclass
      AND conname = 'v2_pilot_invoice_document_firm_number_key') THEN
    ALTER TABLE app.v2_pilot_invoice_document ADD CONSTRAINT v2_pilot_invoice_document_firm_number_key
      UNIQUE (tenant_id, firm_key, invoice_number);
  END IF;
  ALTER TABLE app.v2_pilot_invoice_document DROP CONSTRAINT IF EXISTS v2_pilot_invoice_document_tenant_id_invoice_number_key;

  CREATE OR REPLACE FUNCTION app.v2_pilot_invoice_document_immutable() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    RAISE EXCEPTION 'PILOT_INVOICE_DOCUMENT_IMMUTABLE' USING ERRCODE = '55000';
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_invoice_document_immutable() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_pilot_invoice_document_immutable ON app.v2_pilot_invoice_document;
  CREATE TRIGGER v2_pilot_invoice_document_immutable BEFORE UPDATE OR DELETE ON app.v2_pilot_invoice_document
    FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_invoice_document_immutable();

  -- Outside review A8.9 and A8.13 (26 Dec): every amount inside a frozen copy, not only its headline figures. Each money
  -- field is a JSON whole number (never a string or a fraction); the headline figures are the invoice's own; the lines
  -- add up to the net; each deduction row adds up; the deductions are exactly the ones the invoice took off (p_billed:
  -- [{number, netPence, taxPence}], empty for anything but a final invoice); and what is due is the total less them.
  CREATE OR REPLACE FUNCTION app.v2_pilot_invoice_money_ok(d jsonb, p_net bigint, p_tax bigint, p_total bigint, p_billed jsonb)
  RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    v jsonb;
    billed_row jsonb;
    line_sum numeric := 0;
    less_net numeric := 0;
    less_tax numeric := 0;
    less_total numeric := 0;
  BEGIN
    IF jsonb_typeof(d) IS DISTINCT FROM 'object' OR jsonb_typeof(d->'lines') IS DISTINCT FROM 'array'
      OR jsonb_typeof(d->'billed') IS DISTINCT FROM 'array' OR jsonb_typeof(d->'due') IS DISTINCT FROM 'object'
      OR jsonb_typeof(p_billed) IS DISTINCT FROM 'array' OR jsonb_array_length(d->'lines') = 0 THEN
      RETURN false;
    END IF;
    FOR v IN SELECT x FROM (VALUES (d->'netPence'), (d->'taxPence'), (d->'totalPence'), (d->'due'->'netPence'),
        (d->'due'->'taxPence'), (d->'due'->'totalPence')) AS t(x)
      UNION ALL SELECT l->'netPence' FROM jsonb_array_elements(d->'lines') l
      UNION ALL SELECT b->k FROM jsonb_array_elements(d->'billed') b CROSS JOIN unnest(ARRAY['netPence', 'taxPence', 'totalPence']) k LOOP
      IF jsonb_typeof(v) IS DISTINCT FROM 'number' OR (v #>> '{}')::numeric <> trunc((v #>> '{}')::numeric) THEN
        RETURN false;
      END IF;
    END LOOP;
    IF ((d->>'netPence')::numeric, (d->>'taxPence')::numeric, (d->>'totalPence')::numeric) IS DISTINCT FROM (p_net::numeric, p_tax::numeric, p_total::numeric) THEN
      RETURN false;
    END IF;
    SELECT sum((l->>'netPence')::numeric) INTO line_sum FROM jsonb_array_elements(d->'lines') l;
    IF line_sum IS DISTINCT FROM p_net::numeric THEN RETURN false; END IF;
    FOR billed_row IN SELECT b FROM jsonb_array_elements(d->'billed') b LOOP
      IF (billed_row->>'netPence')::numeric + (billed_row->>'taxPence')::numeric <> (billed_row->>'totalPence')::numeric THEN RETURN false; END IF;
      less_net := less_net + (billed_row->>'netPence')::numeric;
      less_tax := less_tax + (billed_row->>'taxPence')::numeric;
      less_total := less_total + (billed_row->>'totalPence')::numeric;
    END LOOP;
    IF (SELECT coalesce(jsonb_agg(jsonb_build_array(b->>'number', (b->>'netPence')::numeric, (b->>'taxPence')::numeric)
          ORDER BY b->>'number', (b->>'netPence')::numeric, (b->>'taxPence')::numeric), '[]') FROM jsonb_array_elements(d->'billed') b)
      IS DISTINCT FROM (SELECT coalesce(jsonb_agg(jsonb_build_array(e->>'number', (e->>'netPence')::numeric, (e->>'taxPence')::numeric)
          ORDER BY e->>'number', (e->>'netPence')::numeric, (e->>'taxPence')::numeric), '[]') FROM jsonb_array_elements(p_billed) e) THEN
      RETURN false;
    END IF;
    RETURN ((d->'due'->>'netPence')::numeric, (d->'due'->>'taxPence')::numeric, (d->'due'->>'totalPence')::numeric)
      IS NOT DISTINCT FROM (p_net - less_net, p_tax - less_tax, p_total - less_total);
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_invoice_money_ok(jsonb, bigint, bigint, bigint, jsonb) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_invoice_money_ok(jsonb, bigint, bigint, bigint, jsonb) TO jobguard_runtime;

  -- Outside review repair delta (26 Dec, A8.9): the copy's lines are the invoice's own lines, one by one and in order, not
  -- just lines that add up to the net. p_lines is [[description, netPence], ...]; a NULL description checks the amount only
  -- (a deposit, stage or credit note has one line whose wording the copy chooses).
  CREATE OR REPLACE FUNCTION app.v2_pilot_invoice_lines_ok(d jsonb, p_lines jsonb)
  RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $fn$
    SELECT jsonb_typeof(d->'lines') = 'array' AND jsonb_typeof(p_lines) = 'array'
      AND jsonb_array_length(d->'lines') = jsonb_array_length(p_lines)
      AND NOT EXISTS (SELECT FROM jsonb_array_elements(d->'lines') WITH ORDINALITY l(line, n)
        JOIN jsonb_array_elements(p_lines) WITH ORDINALITY e(want, m) ON m = n
        WHERE jsonb_typeof(line->'netPence') IS DISTINCT FROM 'number'
          OR (line->>'netPence')::numeric IS DISTINCT FROM (want->>1)::numeric
          OR (want->>0 IS NOT NULL AND btrim(line->>'description') IS DISTINCT FROM btrim(want->>0)))
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_pilot_invoice_lines_ok(jsonb, jsonb) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_pilot_invoice_lines_ok(jsonb, jsonb) TO jobguard_runtime;

  -- A frozen copy only for an invoice that exists on the same job, with the same number and kind, and money that is the
  -- invoice's own throughout (app.v2_pilot_invoice_money_ok above; a copy missing a field is refused, never let through as
  -- SQL NULL). Not a definer: it reads the invoice tables with the inserting session's own firm rules.
  CREATE OR REPLACE FUNCTION app.v2_pilot_invoice_document_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    IF NEW.firm_key IS DISTINCT FROM app.current_firm_profile_key()
      OR NOT coalesce(jsonb_typeof(NEW.document) = 'object' AND NEW.document->>'version' = 'pilot-invoice.v1'
        AND NEW.document->>'kind' = NEW.invoice_kind AND NEW.document->>'number' = NEW.invoice_number, false)
      OR (CASE WHEN NEW.invoice_kind = 'final'
      THEN NOT EXISTS (SELECT FROM app.customer_invoice i WHERE (i.tenant_id, i.job_id, i.id, i.invoice_number)
        = (NEW.tenant_id, NEW.job_id, NEW.invoice_id, NEW.invoice_number) AND app.v2_pilot_invoice_money_ok(NEW.document,
        i.net_pence, i.tax_pence, i.total_pence, (SELECT coalesce(jsonb_agg(jsonb_build_object('number', x.stage_invoice_number,
          'netPence', x.net_pence, 'taxPence', x.tax_pence)), '[]') FROM app.v2_final_invoice_deduction x
          WHERE (x.tenant_id, x.job_id, x.final_invoice_id) = (i.tenant_id, i.job_id, i.id)))
        AND app.v2_pilot_invoice_lines_ok(NEW.document, (SELECT coalesce(jsonb_agg(jsonb_build_array(f.description, f.net_pence)
          ORDER BY f.line_kind, f.ordinal, f.id), '[]') FROM app.final_account_line f
          WHERE (f.tenant_id, f.job_id, f.final_account_revision_id) = (i.tenant_id, i.job_id, i.final_account_revision_id))))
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
  DROP TRIGGER IF EXISTS v2_pilot_invoice_document_guard ON app.v2_pilot_invoice_document;
  CREATE TRIGGER v2_pilot_invoice_document_guard BEFORE INSERT ON app.v2_pilot_invoice_document
    FOR EACH ROW EXECUTE FUNCTION app.v2_pilot_invoice_document_guard();

  ALTER TABLE app.v2_pilot_invoice_document ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_pilot_invoice_document FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS v2_pilot_invoice_document_runtime ON app.v2_pilot_invoice_document;
  CREATE POLICY v2_pilot_invoice_document_runtime ON app.v2_pilot_invoice_document FOR ALL TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_pilot_invoice_document;
  CREATE POLICY v2_practice_firm ON app.v2_pilot_invoice_document AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id, j.id) = (v2_pilot_invoice_document.tenant_id, v2_pilot_invoice_document.job_id)));
  REVOKE ALL ON app.v2_pilot_invoice_document FROM PUBLIC, jobguard_identity, jobguard_worker, jobguard_shadow, jobguard_infrastructure;
  GRANT SELECT, INSERT ON app.v2_pilot_invoice_document TO jobguard_runtime;
END
$v2$;
COMMIT;
