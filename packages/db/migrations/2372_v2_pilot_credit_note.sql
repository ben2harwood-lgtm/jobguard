-- CREDIT-NOTE A (RED money, V2 only). A builder who made a mistake on an issued final invoice (or an invoice for extra
-- work) corrects it with a credit note. Main's credit routine (app.issue_practice_customer_credit_note) already credits
-- an invoice with the invoice's own VAT, conserves the original and replays a repeated command. On V2 three things
-- stopped it being a real credit note, and this migration changes only those:
-- - its number came from one sequence for the whole backing tenant ("DEMO-CN-000001"), shared by every firm. It now
--   comes from the firm's one invoice number run (2308 already accepts the kind 'credit'), so a firm's credit note is
--   numbered next after its invoices, under the run's lock, inside the issuing transaction;
-- - main's credit notes keep UNIQUE(tenant_id, credit_number): with per-firm numbers two firms using the same prefix
--   would clash (the same mistake 2366 first made). Each credit now carries the firm of its own invoice (v2_firm_key,
--   set only by a trigger from app.customer_invoice) and its number is unique per firm, as 2344 did for invoices;
-- - the pilot's frozen plain document (2366) may be a credit note, naming a credit of the job with the same number
--   and firm.
-- Main's practice paper on the credit row is unchanged (rehearsal keeps it; the pilot renders the frozen copy).
-- Deposit and stage invoices are still not credited here (CREDIT-NOTE B, 2373). On main's databases nothing happens.
-- v2-after: 2366_v2_pilot_invoice_document, 2368_v2_supplementary_invoice
BEGIN;

DO $v2$
DECLARE
  body text;
  old_lines constant text := E'INSERT INTO app.customer_credit_note_sequence(id,tenant_id,next_number)VALUES(gen_random_uuid(),p_tenant,2)\n ON CONFLICT(tenant_id) DO UPDATE SET next_number=app.customer_credit_note_sequence.next_number+1 RETURNING next_number-1 INTO n;\n number:=''DEMO-CN-''||lpad(n::text,6,''0'');';
  new_line constant text := E'number:=app.v2_allocate_invoice_number(p_tenant,''credit'',new_id);';
  -- Outside review R2 (A8.37): main works out a credit's VAT (half-up on the cumulative credited net, and exactly the
  -- invoice's VAT for the credit that reaches its full net) against the invoice row. A V2 final invoice's row is the
  -- whole account BEFORE its stage deductions, so near the end that VAT could be a penny off what the invoice charged:
  -- the exact remaining credit was refused, or a VAT penny was left that no credit could take. Right after the routine
  -- reads the invoice, its net, VAT and total become what the invoice charged (less its deductions), so every check
  -- and the VAT rule work on those. An invoice with no deductions keeps its own figures.
  old_inv constant text := E'IF NOT FOUND THEN RAISE EXCEPTION ''INVOICE_NOT_FOUND''; END IF;';
  new_inv constant text := E'IF NOT FOUND THEN RAISE EXCEPTION ''INVOICE_NOT_FOUND''; END IF;\n -- 2372: credits are worked out on what a V2 final invoice charged, after its stage deductions.\n SELECT inv.net_pence-COALESCE(sum(x.net_pence),0),inv.tax_pence-COALESCE(sum(x.tax_pence),0),inv.total_pence-COALESCE(sum(x.net_pence+x.tax_pence),0)\n INTO inv.net_pence,inv.tax_pence,inv.total_pence FROM app.v2_final_invoice_deduction x WHERE(x.tenant_id,x.final_invoice_id)=(p_tenant,p_invoice);';
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, after 2368 (and so after 2308, 2344 and 2366).
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_invoice_number') IS NULL OR to_regclass('app.v2_pilot_invoice_document') IS NULL
    OR NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'app.customer_invoice'::regclass AND attname = 'v2_firm_key')
    OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  -- Each credit note carries its invoice's firm; its number is unique per firm. A credit with no firm (every other
  -- tenant) keeps a tenant-wide unique number.
  ALTER TABLE app.customer_credit_note ADD COLUMN IF NOT EXISTS v2_firm_key text;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.customer_credit_note'::regclass
      AND conname = 'customer_credit_note_v2_firm_key_practice') THEN
    ALTER TABLE app.customer_credit_note ADD CONSTRAINT customer_credit_note_v2_firm_key_practice CHECK (v2_firm_key IS NULL
      OR (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid AND v2_firm_key ~ '^practice:[a-f0-9]{64}$'));
  END IF;
  CREATE UNIQUE INDEX IF NOT EXISTS customer_credit_note_number_per_firm ON app.customer_credit_note (tenant_id, v2_firm_key, credit_number)
    WHERE v2_firm_key IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS customer_credit_note_number_no_firm ON app.customer_credit_note (tenant_id, credit_number)
    WHERE v2_firm_key IS NULL;
  CREATE OR REPLACE FUNCTION app.v2_customer_credit_note_firm() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    -- The credit's own invoice says the firm (2344 set it from the invoice's job); nothing else can.
    SELECT i.v2_firm_key INTO NEW.v2_firm_key FROM app.customer_invoice i
    WHERE (i.tenant_id, i.job_id, i.id) = (NEW.tenant_id, NEW.job_id, NEW.invoice_id);
    RETURN NEW;
  END
  $fn$;
  ALTER FUNCTION app.v2_customer_credit_note_firm() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_customer_credit_note_firm() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_customer_credit_note_firm ON app.customer_credit_note;
  CREATE TRIGGER v2_customer_credit_note_firm BEFORE INSERT ON app.customer_credit_note
    FOR EACH ROW EXECUTE FUNCTION app.v2_customer_credit_note_firm();
  ALTER TABLE app.customer_credit_note DROP CONSTRAINT IF EXISTS customer_credit_note_tenant_id_credit_number_key;

  -- The credit routine numbers a credit note from the firm's run, and works out a credit on what the invoice charged
  -- (two substitutions; nothing else in the body changes).
  SELECT pg_get_functiondef('app.issue_practice_customer_credit_note(uuid,uuid,uuid,uuid,uuid,bigint,text,text)'::regprocedure)
    INTO body;
  IF position(new_line IN body) = 0 THEN
    IF array_length(string_to_array(body, old_lines), 1) <> 2 THEN
      RAISE EXCEPTION '2372: main''s credit number lines must appear exactly once in the credit routine';
    END IF;
    EXECUTE replace(body, old_lines, new_line);
  END IF;
  SELECT pg_get_functiondef('app.issue_practice_customer_credit_note(uuid,uuid,uuid,uuid,uuid,bigint,text,text)'::regprocedure)
    INTO body;
  IF position(new_inv IN body) = 0 THEN
    IF array_length(string_to_array(body, old_inv), 1) <> 2 THEN
      RAISE EXCEPTION '2372: main''s invoice lookup line must appear exactly once in the credit routine';
    END IF;
    EXECUTE replace(body, old_inv, new_inv);
  END IF;

  -- Review P1 (both Claude reviews): a V2 final invoice's own row holds the whole account before its stage deductions
  -- (2322/2323 record those in app.v2_final_invoice_deduction). Main's routine caps a credit at the row's amounts, so
  -- it would credit VAT and money the final invoice never charged. A credit may take at most the invoice's net, VAT and
  -- total less its deductions and earlier credits. An invoice with no deductions is unchanged.
  CREATE OR REPLACE FUNCTION app.v2_credit_within_charged() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    inv record; d_net bigint; d_tax bigint; c_net bigint; c_tax bigint; c_total bigint;
  BEGIN
    SELECT coalesce(sum(x.net_pence), 0), coalesce(sum(x.tax_pence), 0) INTO d_net, d_tax FROM app.v2_final_invoice_deduction x
    WHERE (x.tenant_id, x.final_invoice_id) = (NEW.tenant_id, NEW.invoice_id);
    -- The deduction rows are visible only under the invoice's own firm binding (2322's forced RLS). Main's credit routine
    -- always runs under it (the session's practice pool), so an empty sum here means the final has no deductions.
    IF d_net = 0 AND d_tax = 0 THEN RETURN NEW; END IF;
    SELECT i.net_pence, i.tax_pence, i.total_pence INTO inv FROM app.customer_invoice i
    WHERE (i.tenant_id, i.job_id, i.id) = (NEW.tenant_id, NEW.job_id, NEW.invoice_id);
    SELECT coalesce(-sum(c.net_pence), 0), coalesce(-sum(c.tax_pence), 0), coalesce(-sum(c.total_pence), 0)
      INTO c_net, c_tax, c_total FROM app.customer_credit_note c WHERE (c.tenant_id, c.invoice_id) = (NEW.tenant_id, NEW.invoice_id);
    IF c_net - NEW.net_pence > inv.net_pence - d_net OR c_tax - NEW.tax_pence > inv.tax_pence - d_tax
      OR c_total - NEW.total_pence > inv.total_pence - d_net - d_tax THEN
      RAISE EXCEPTION 'CREDIT_EXCEEDS_AVAILABLE_AMOUNT';
    END IF;
    RETURN NEW;
  END
  $fn$;
  ALTER FUNCTION app.v2_credit_within_charged() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_credit_within_charged() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_credit_within_charged ON app.customer_credit_note;
  CREATE TRIGGER v2_credit_within_charged BEFORE INSERT ON app.customer_credit_note
    FOR EACH ROW EXECUTE FUNCTION app.v2_credit_within_charged();

  -- The pilot's frozen plain document may be a credit note of the job: same number, same firm. The kinds rule keeps
  -- 2368's name, so a rerun of 2368 (which keeps a rule of that name) never narrows it again.
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.v2_pilot_invoice_document'::regclass
      AND conname = 'v2_pilot_invoice_document_kind' AND pg_get_constraintdef(oid) LIKE '%''credit''%') THEN
    ALTER TABLE app.v2_pilot_invoice_document DROP CONSTRAINT IF EXISTS v2_pilot_invoice_document_kind;
    ALTER TABLE app.v2_pilot_invoice_document ADD CONSTRAINT v2_pilot_invoice_document_kind
      CHECK (invoice_kind IN ('deposit', 'stage', 'final', 'supplementary', 'credit'));
  END IF;
  CREATE OR REPLACE FUNCTION app.v2_pilot_invoice_document_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
  BEGIN
    -- 2366/2368's rule (outside review): version, kind and number are the document's own, and so is every amount in it
    -- (2366's app.v2_pilot_invoice_money_ok). A credit note's copy shows the credit's amounts as negatives.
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
