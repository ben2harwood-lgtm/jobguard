-- H1 IV-01b (RED money/firm): each practice firm numbers its invoices in its own namespace.
-- (app.v2_stage_invoice, Q149 2322, gets the same per-firm key when it is present.)
-- Every V2 practice firm shares one backing tenant, so 2308 kept invoice prefixes unique across that tenant (main's
-- customer_invoice has UNIQUE(tenant_id, invoice_number)) and refused another firm's prefix with PREFIX_TAKEN. That
-- refusal told one firm which prefixes another firm uses (#1464 Codex P1). Two firms may now both number "INV-1":
--   - app.v2_invoice_number_run: the tenant-wide UNIQUE(tenant_id, prefix) goes; one run per firm stays (its key).
--   - app.v2_invoice_number: UNIQUE(tenant_id, invoice_number) becomes UNIQUE(tenant_id, firm_key, invoice_number),
--     plus UNIQUE(tenant_id, document_id, invoice_number) (a document's own number).
--   - app.customer_invoice: a new column v2_firm_key, set only by a trigger from the invoice's own job (a practice
--     job's namespace digest, or the firm that owns an imported practice job), never from the session or the writer.
--     The number is unique per firm (partial unique index); an invoice with no firm (every other tenant) keeps a
--     tenant-wide unique number (partial unique index). Main's tenant-wide constraint goes on the V2 database only.
--   - app.v2_set_invoice_number_run: the cross-firm prefix checks go. A reserved prefix (CN, COPY, CREDIT, DEMO,
--     DRAFT, PROFORMA, SAMPLE, TEST, VOID: numbers that read as a credit, test or void document) is refused with
--     PREFIX_UNAVAILABLE unless the firm already runs it (#1464's rule, which this replaces). Everything else is 2308's.
--   - The definers' owner policies see only the bound firm's rows, so no definer reads another firm's prefixes.
-- Applied like 2308: only by the V2 bootstrap's administrator pass; a no-op elsewhere. Safe to run twice.
BEGIN;

DO $v2$
DECLARE
  stage_key text;
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  IF to_regclass('app.v2_invoice_number') IS NULL
    OR to_regprocedure('app.v2_set_invoice_number_run(text,text,bigint,integer)') IS NULL THEN
    RAISE EXCEPTION 'V2 migration 2344 requires 2308''s invoice number run';
  END IF;
  SET LOCAL ROLE jobguard_migration;

  -- Numbers: unique per firm, and per document.
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.v2_invoice_number'::regclass
      AND conname = 'v2_invoice_number_firm_number_key') THEN
    ALTER TABLE app.v2_invoice_number ADD CONSTRAINT v2_invoice_number_firm_number_key
      UNIQUE (tenant_id, firm_key, invoice_number);
  END IF;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.v2_invoice_number'::regclass
      AND conname = 'v2_invoice_number_document_number_key') THEN
    ALTER TABLE app.v2_invoice_number ADD CONSTRAINT v2_invoice_number_document_number_key
      UNIQUE (tenant_id, document_id, invoice_number);
  END IF;
  ALTER TABLE app.v2_invoice_number DROP CONSTRAINT IF EXISTS v2_invoice_number_tenant_id_invoice_number_key;
  ALTER TABLE app.v2_invoice_number_run DROP CONSTRAINT IF EXISTS v2_invoice_number_run_tenant_id_prefix_key;
  -- Q149's stage invoices (2322, when present: late migrations all run again on every bootstrap start, so an upgraded
  -- database gets this once 2322 lands) take their numbers from the same run: the same per-firm key.
  IF to_regclass('app.v2_stage_invoice') IS NOT NULL AND EXISTS (SELECT FROM pg_attribute
      WHERE attrelid = to_regclass('app.v2_stage_invoice') AND attname = 'firm_key' AND NOT attisdropped) THEN
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.v2_stage_invoice'::regclass
        AND conname = 'v2_stage_invoice_firm_number_key') THEN
      ALTER TABLE app.v2_stage_invoice ADD CONSTRAINT v2_stage_invoice_firm_number_key UNIQUE (tenant_id, firm_key, invoice_number);
    END IF;
    -- Its tenant-wide number key, found by its columns (whatever 2322 named it).
    FOR stage_key IN SELECT c.conname FROM pg_constraint c WHERE c.conrelid = 'app.v2_stage_invoice'::regclass AND c.contype = 'u'
        AND (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM unnest(c.conkey) k(n)
          JOIN pg_attribute a ON (a.attrelid, a.attnum) = (c.conrelid, k.n)) = ARRAY['invoice_number', 'tenant_id'] LOOP
      EXECUTE format('ALTER TABLE app.v2_stage_invoice DROP CONSTRAINT %I', stage_key);
    END LOOP;
  END IF;

  -- The definers see only the bound firm's rows (2308 let them read every firm's, for the cross-firm prefix check).
  DROP POLICY IF EXISTS v2_invoice_number_run_owner ON app.v2_invoice_number_run;
  CREATE POLICY v2_invoice_number_run_owner ON app.v2_invoice_number_run FOR ALL TO jobguard_migration
    USING (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid AND firm_key = app.current_firm_profile_key())
    WITH CHECK (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid AND firm_key = app.current_firm_profile_key());
  DROP POLICY IF EXISTS v2_invoice_number_owner ON app.v2_invoice_number;
  CREATE POLICY v2_invoice_number_owner ON app.v2_invoice_number FOR ALL TO jobguard_migration
    USING (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid AND firm_key = app.current_firm_profile_key())
    WITH CHECK (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid AND firm_key = app.current_firm_profile_key());

  -- Customer invoices: each one carries the firm of its own job (v2_firm_key, set only by the trigger below from the
  -- job, never from the session or the writer). A number is unique per firm; an invoice with no firm (every tenant
  -- but the practice tenant, or a practice job no firm owns) keeps the tenant-wide unique number it had.
  ALTER TABLE app.customer_invoice ADD COLUMN IF NOT EXISTS v2_firm_key text;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'app.customer_invoice'::regclass
      AND conname = 'customer_invoice_v2_firm_key_practice') THEN
    ALTER TABLE app.customer_invoice ADD CONSTRAINT customer_invoice_v2_firm_key_practice CHECK (v2_firm_key IS NULL
      OR (tenant_id = '11111111-1111-4111-8111-111111111111'::uuid AND v2_firm_key ~ '^practice:[a-f0-9]{64}$'));
  END IF;
  CREATE UNIQUE INDEX IF NOT EXISTS customer_invoice_number_per_firm ON app.customer_invoice (tenant_id, v2_firm_key, invoice_number)
    WHERE v2_firm_key IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS customer_invoice_number_no_firm ON app.customer_invoice (tenant_id, invoice_number)
    WHERE v2_firm_key IS NULL;
  -- The firm of the invoice's job: a practice job's own namespace digest, or for an imported practice job (no digest)
  -- the bound firm only when that firm owns the job (2106's rule). Anything else has no firm.
  CREATE OR REPLACE FUNCTION app.v2_customer_invoice_firm() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    digest text;
    provenance text;
  BEGIN
    NEW.v2_firm_key := NULL;
    IF NEW.tenant_id = '11111111-1111-4111-8111-111111111111'::uuid THEN
      SELECT j.practice_session_digest, j.provenance INTO digest, provenance FROM app.job j
      WHERE (j.tenant_id, j.id) = (NEW.tenant_id, NEW.job_id);
      IF digest IS NOT NULL THEN
        NEW.v2_firm_key := 'practice:' || digest;
      ELSIF provenance = 'imported' AND app.v2_firm_owns_imported_job(NEW.tenant_id, NEW.job_id) THEN
        NEW.v2_firm_key := app.current_firm_profile_key();
      END IF;
    END IF;
    RETURN NEW;
  END
  $fn$;
  ALTER FUNCTION app.v2_customer_invoice_firm() OWNER TO jobguard_migration;
  REVOKE ALL ON FUNCTION app.v2_customer_invoice_firm() FROM PUBLIC;
  DROP TRIGGER IF EXISTS v2_customer_invoice_firm ON app.customer_invoice;
  CREATE TRIGGER v2_customer_invoice_firm BEFORE INSERT OR UPDATE OF tenant_id, job_id, v2_firm_key, invoice_number
    ON app.customer_invoice FOR EACH ROW EXECUTE FUNCTION app.v2_customer_invoice_firm();
  ALTER TABLE app.customer_invoice DROP CONSTRAINT IF EXISTS customer_invoice_tenant_id_invoice_number_key;

  -- The owner's setting: 2308's body without the cross-firm prefix checks, plus the reserved prefixes.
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
    -- IV-01b: numbers are the firm's own, so another firm's prefix is never checked. The run only moves forward, so
    -- going back to a prefix this firm used before can't repeat one of its numbers. A reserved prefix reads as a
    -- credit, test or void document; a firm keeps one it already runs.
    IF p_prefix = ANY (ARRAY['CN', 'COPY', 'CREDIT', 'DEMO', 'DRAFT', 'PROFORMA', 'SAMPLE', 'TEST', 'VOID'])
      AND run.prefix IS DISTINCT FROM p_prefix THEN
      RAISE EXCEPTION 'PREFIX_UNAVAILABLE' USING ERRCODE = '23505';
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
END
$v2$;

COMMIT;
