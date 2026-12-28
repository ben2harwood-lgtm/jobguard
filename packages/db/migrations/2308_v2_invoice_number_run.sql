-- Q150 / V2 per-firm invoice number run (K5B-2 decision, 8 Dec 2026). Each firm has one numbered run that covers every
-- V2 invoice it issues (final now; stage, deposit and credit notes reuse the same allocation). The owner sets the
-- prefix and the next number; the run only moves forward, never below the highest number issued. A number is taken
-- under the run's row lock inside the issuing transaction, so a refused or rolled-back issue consumes nothing and two
-- issues at once get consecutive numbers. A replayed issue keeps its number (main's command receipt replays before
-- the allocation is reached, and a document that already has a number gets the same one back).
--
-- The final invoice switches to the run by re-installing 2201's V2 copy of app.issue_lock_bound_customer_invoice with
-- one substitution: main's two DEMO-CUST sequence lines become app.v2_allocate_invoice_number. Nothing else in the
-- body changes (the Q74 parity test allows exactly this and 2201's predicate swap). Main's older practice invoice
-- issue (app.issue_practice_customer_invoice, POST /customer-invoices) gets one added line on V2: it refuses with
-- V2_INVOICE_GATE_REQUIRED, so no V2 invoice skips the VAT gate or takes a DEMO-CUST number. Main's databases: a no-op.
--
-- Practice-only limit: every V2 practice firm shares one backing tenant, and main's customer_invoice keeps
-- UNIQUE(tenant_id, invoice_number). Prefixes are therefore unique across the practice tenant ("PREFIX_TAKEN"), and a
-- number is prefix-number with a prefix that has no hyphen, so two firms' numbers can never collide.
BEGIN;

DO $v2$
DECLARE
  body text;
  old_lines constant text := E'INSERT INTO app.customer_invoice_sequence(id,tenant_id,next_number) VALUES(gen_random_uuid(),p_tenant,2) ON CONFLICT(tenant_id) DO UPDATE SET next_number=app.customer_invoice_sequence.next_number+1 RETURNING next_number-1 INTO n;\n number:=''DEMO-CUST-''||lpad(n::text,6,''0'');';
  new_line constant text := 'PERFORM app.v2_vat_gate_hold(p_tenant,p_job,p_command); number:=app.v2_allocate_invoice_number(p_tenant,''final'',invoice_id);';
  practice_anchor constant text := E'THEN RAISE EXCEPTION ''tenant context mismatch'' USING ERRCODE=''42501''; END IF;';
  practice_refusal constant text := E'\n IF current_database()=''jobguard_v2_local'' THEN RAISE EXCEPTION ''V2_INVOICE_GATE_REQUIRED'' USING ERRCODE=''42501''; END IF;';
BEGIN
  -- Only the V2 bootstrap's administrator pass applies it, as 2201.
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  CREATE TABLE IF NOT EXISTS app.v2_invoice_number_run (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    prefix text NOT NULL CHECK (prefix ~ '^[A-Z0-9]{1,10}$'),
    -- 1000000000 is the run's "used up" state, after 999999999 is issued (Codex round 3): nothing more can be issued.
    next_number bigint NOT NULL CHECK (next_number BETWEEN 1 AND 1000000000),
    highest_issued bigint NOT NULL DEFAULT 0 CHECK (highest_issued >= 0),
    revision integer NOT NULL CHECK (revision BETWEEN 1 AND 2147483647),
    updated_by uuid NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, firm_key),
    UNIQUE (tenant_id, prefix),
    CHECK (next_number > highest_issued)
  );
  CREATE TABLE IF NOT EXISTS app.v2_invoice_number (
    tenant_id uuid NOT NULL,
    firm_key text NOT NULL CHECK (firm_key ~ '^practice:[a-f0-9]{64}$'),
    number bigint NOT NULL CHECK (number BETWEEN 1 AND 999999999),
    invoice_number text NOT NULL CHECK (invoice_number ~ '^[A-Z0-9]{1,10}-[0-9]{1,9}$'),
    document_kind text NOT NULL CHECK (document_kind IN ('final', 'stage', 'deposit', 'credit')),
    document_id uuid NOT NULL,
    allocated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant_id, firm_key, number),
    UNIQUE (tenant_id, invoice_number),
    UNIQUE (tenant_id, document_id),
    FOREIGN KEY (tenant_id, firm_key) REFERENCES app.v2_invoice_number_run (tenant_id, firm_key)
  );
  ALTER TABLE app.v2_invoice_number_run ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_invoice_number_run FORCE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_invoice_number ENABLE ROW LEVEL SECURITY;
  ALTER TABLE app.v2_invoice_number FORCE ROW LEVEL SECURITY;
  -- Runtime reads its own firm's rows only; it writes nothing directly (the owner's setting and the allocation are
  -- the two definers below).
  DROP POLICY IF EXISTS v2_invoice_number_run_runtime ON app.v2_invoice_number_run;
  CREATE POLICY v2_invoice_number_run_runtime ON app.v2_invoice_number_run FOR SELECT TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_invoice_number_run;
  CREATE POLICY v2_practice_firm ON app.v2_invoice_number_run AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (firm_key = (SELECT app.current_firm_profile_key()));
  DROP POLICY IF EXISTS v2_invoice_number_runtime ON app.v2_invoice_number;
  CREATE POLICY v2_invoice_number_runtime ON app.v2_invoice_number FOR SELECT TO jobguard_runtime
    USING (tenant_id = (SELECT app.lp11_policy_tenant()) AND firm_key = (SELECT app.current_firm_profile_key()));
  DROP POLICY IF EXISTS v2_practice_firm ON app.v2_invoice_number;
  CREATE POLICY v2_practice_firm ON app.v2_invoice_number AS RESTRICTIVE FOR ALL TO jobguard_runtime
    USING (firm_key = (SELECT app.current_firm_profile_key()))
    WITH CHECK (firm_key = (SELECT app.current_firm_profile_key()));
  -- The two definers run as the table owner: they see the bound firm's run, and the prefix check sees every prefix.
  DROP POLICY IF EXISTS v2_invoice_number_run_owner ON app.v2_invoice_number_run;
  CREATE POLICY v2_invoice_number_run_owner ON app.v2_invoice_number_run FOR ALL TO jobguard_migration
    USING (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid)
    WITH CHECK (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid AND firm_key = app.current_firm_profile_key());
  DROP POLICY IF EXISTS v2_invoice_number_owner ON app.v2_invoice_number;
  -- Every firm's issued numbers are visible to the definers (a prefix another firm has issued under stays theirs);
  -- each writes only its bound firm's.
  CREATE POLICY v2_invoice_number_owner ON app.v2_invoice_number FOR ALL TO jobguard_migration
    USING (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid)
    WITH CHECK (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid AND firm_key = app.current_firm_profile_key());
  REVOKE ALL ON app.v2_invoice_number_run, app.v2_invoice_number FROM PUBLIC, jobguard_identity, jobguard_worker,
    jobguard_shadow, jobguard_infrastructure;
  GRANT SELECT ON app.v2_invoice_number_run, app.v2_invoice_number TO jobguard_runtime;

  -- The owner sets the run: the signed-in person's own credential digest must be a live owner credential of the bound
  -- firm (app.v2_work_plan_editor, as Q133's registration). The next number only moves forward and never at or below
  -- the highest number issued. expected_revision 0 creates the run.
  CREATE OR REPLACE FUNCTION app.v2_set_invoice_number_run(credential text, p_prefix text, p_next bigint,
    expected_revision integer) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    t uuid := app.current_tenant();
    firm text := app.current_firm_profile_key();
    editor uuid;
    run app.v2_invoice_number_run;
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid
      OR firm IS NULL OR credential IS NULL OR credential !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'INVOICE_NUMBER_EDITOR_REQUIRED' USING ERRCODE = '42501';
    END IF;
    BEGIN
      editor := app.v2_work_plan_editor(credential);
    EXCEPTION WHEN invalid_authorization_specification OR insufficient_privilege THEN editor := NULL;
    END;
    IF editor IS NULL THEN RAISE EXCEPTION 'INVOICE_NUMBER_EDITOR_REQUIRED' USING ERRCODE = '42501'; END IF;
    IF p_prefix IS NULL OR p_prefix !~ '^[A-Z0-9]{1,10}$' OR p_next IS NULL OR p_next NOT BETWEEN 1 AND 999999999
      OR expected_revision IS NULL OR expected_revision < 0 THEN
      RAISE EXCEPTION 'INVOICE_NUMBER_RUN_INVALID' USING ERRCODE = '22023';
    END IF;
    -- One run per firm; the row lock (or, for a new run, the firm's advisory lock) orders a setting against issues.
    PERFORM pg_advisory_xact_lock(hashtext('v2_invoice_number_run:' || firm));
    SELECT * INTO run FROM app.v2_invoice_number_run WHERE tenant_id = t AND firm_key = firm FOR UPDATE;
    IF coalesce(run.revision, 0) <> expected_revision THEN
      RAISE EXCEPTION 'INVOICE_NUMBER_RUN_VERSION_CONFLICT' USING ERRCODE = '40001';
    END IF;
    IF run.revision IS NOT NULL AND p_next < run.next_number THEN
      RAISE EXCEPTION 'INVOICE_NUMBER_RUN_BACKWARDS' USING ERRCODE = '22023';
    END IF;
    -- A prefix another firm runs now, or has ever issued a number under, is theirs: invoice numbers are unique for
    -- good, so reusing it would collide with their issued numbers.
    IF EXISTS (SELECT FROM app.v2_invoice_number_run x WHERE x.tenant_id = t AND x.prefix = p_prefix AND x.firm_key <> firm)
      OR EXISTS (SELECT FROM app.v2_invoice_number n WHERE n.tenant_id = t AND n.firm_key <> firm
        AND n.invoice_number LIKE p_prefix || '-%') THEN
      RAISE EXCEPTION 'PREFIX_TAKEN' USING ERRCODE = '23505';
    END IF;
    IF run.revision IS NULL THEN
      INSERT INTO app.v2_invoice_number_run (tenant_id, firm_key, prefix, next_number, revision, updated_by)
      VALUES (t, firm, p_prefix, p_next, 1, editor) RETURNING * INTO run;
    ELSE
      UPDATE app.v2_invoice_number_run SET prefix = p_prefix, next_number = p_next, revision = run.revision + 1,
        updated_by = editor, updated_at = clock_timestamp()
      WHERE tenant_id = t AND firm_key = firm RETURNING * INTO run;
    END IF;
    RETURN jsonb_build_object('prefix', run.prefix, 'nextNumber', run.next_number, 'highestIssued', run.highest_issued,
      'revision', run.revision, 'editor', editor);
  END
  $fn$;
  ALTER FUNCTION app.v2_set_invoice_number_run(text, text, bigint, integer) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_set_invoice_number_run(text, text, bigint, integer) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_set_invoice_number_run(text, text, bigint, integer) TO jobguard_runtime;

  -- The next number of the bound firm's run, for one document. Called only inside an issuing routine (owned by
  -- jobguard_migration, not granted to anyone), under the run's row lock. A document that already has a number gets
  -- it back. No run: the builder is asked to set one first.
  CREATE OR REPLACE FUNCTION app.v2_allocate_invoice_number(t uuid, kind text, document uuid) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    firm text := app.current_firm_profile_key();
    run app.v2_invoice_number_run;
    taken text;
    issued text;
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid
      OR firm IS NULL OR document IS NULL OR kind NOT IN ('final', 'stage', 'deposit', 'credit') THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO run FROM app.v2_invoice_number_run WHERE tenant_id = t AND firm_key = firm FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'INVOICE_NUMBER_RUN_REQUIRED' USING ERRCODE = '22023'; END IF;
    SELECT x.invoice_number INTO taken FROM app.v2_invoice_number x WHERE x.tenant_id = t AND x.document_id = document;
    IF taken IS NOT NULL THEN RETURN taken; END IF;
    IF run.next_number > 999999999 THEN RAISE EXCEPTION 'INVOICE_NUMBER_RUN_EXHAUSTED' USING ERRCODE = '22023'; END IF;
    issued := run.prefix || '-' || run.next_number::text;
    INSERT INTO app.v2_invoice_number (tenant_id, firm_key, number, invoice_number, document_kind, document_id)
    VALUES (t, firm, run.next_number, issued, kind, document);
    UPDATE app.v2_invoice_number_run SET highest_issued = run.next_number, next_number = run.next_number + 1
    WHERE tenant_id = t AND firm_key = firm;
    RETURN issued;
  END
  $fn$;
  ALTER FUNCTION app.v2_allocate_invoice_number(uuid, text, uuid) OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_allocate_invoice_number(uuid, text, uuid) FROM PUBLIC;

  -- The VAT gate again, inside the issuing transaction (Q133's check committed before the issue began). Under the
  -- registration's shared lock, so a new registration waits for this issue or this issue sees it: the issue command
  -- needs its checklist, and the firm must still be registered with the number that checklist was given.
  CREATE OR REPLACE FUNCTION app.v2_vat_gate_hold(t uuid, p_job uuid, p_command uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    firm text := app.current_firm_profile_key();
    given text;
    now_number text;
  BEGIN
    IF current_database() <> 'jobguard_v2_local' OR t IS DISTINCT FROM '11111111-1111-4111-8111-111111111111'::uuid
      OR firm IS NULL THEN
      RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock_shared(hashtext('v2_firm_vat_registration:' || firm));
    SELECT c.vat_number INTO given FROM app.v2_invoice_vat_checklist c
    WHERE (c.tenant_id, c.firm_key, c.job_id, c.issue_command_id) = (t, firm, p_job, p_command);
    IF given IS NULL THEN RAISE EXCEPTION 'V2_INVOICE_GATE_REQUIRED' USING ERRCODE = '42501'; END IF;
    SELECT CASE WHEN r.registered THEN r.vat_number END INTO now_number FROM app.v2_firm_vat_registration r
    WHERE (r.tenant_id, r.firm_key) = (t, firm) ORDER BY r.revision DESC LIMIT 1;
    IF now_number IS DISTINCT FROM given THEN RAISE EXCEPTION 'VAT_REGISTRATION_CHANGED' USING ERRCODE = '55000'; END IF;
    -- Codex round 3: the checklist's "private customer" answer is the builder's; the job's saved customer and paying
    -- party, as they are now in this issuing transaction, must both be a person too. A business, landlord or any other
    -- kind is refused here even if it was corrected after the checklist, so nothing is issued.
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

  -- The final invoice takes its number from the run: 2201's V2 body with only the sequence lines substituted.
  SELECT pg_get_functiondef('app.issue_lock_bound_customer_invoice(uuid,uuid,uuid,uuid,uuid,text,text,date,text)'::regprocedure)
    INTO body;
  IF position(new_line IN body) = 0 THEN -- already switched: running 2235 twice changes nothing
    IF array_length(string_to_array(body, old_lines), 1) <> 2 THEN
      RAISE EXCEPTION '2235: main''s invoice sequence lines must appear exactly once in the V2 issue routine';
    END IF;
    EXECUTE replace(body, old_lines, new_line);
  END IF;

  -- Main's older practice invoice issue (POST /customer-invoices) numbers from the tenant-wide DEMO-CUST run and has no
  -- VAT gate. On V2 the only issue is the gated final invoice above, so this one refuses before it reads or writes.
  SELECT pg_get_functiondef('app.issue_practice_customer_invoice(uuid,uuid,uuid,uuid,uuid,text,date)'::regprocedure)
    INTO body;
  IF position(practice_refusal IN body) = 0 THEN
    IF array_length(string_to_array(body, practice_anchor), 1) <> 2 THEN
      RAISE EXCEPTION '2235: the tenant check must appear exactly once in the V2 practice invoice routine';
    END IF;
    EXECUTE replace(body, practice_anchor, practice_anchor || practice_refusal);
  END IF;
END
$v2$;
COMMIT;
