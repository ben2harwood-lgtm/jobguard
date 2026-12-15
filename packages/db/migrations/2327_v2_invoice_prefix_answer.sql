-- H1 IV-01a (RED firm): the invoice prefix refusal no longer tells one practice firm that another holds a prefix.
-- 2308's app.v2_set_invoice_number_run answered PREFIX_TAKEN only when another firm ran the prefix or had issued a
-- number under it. Practice firms share one backing tenant (main's customer_invoice keeps UNIQUE(tenant_id,
-- invoice_number)), so prefixes stay unique across it; the refusal is now PREFIX_UNAVAILABLE, given at the same point
-- for a reserved prefix too (CN, COPY, CREDIT, DEMO, DRAFT, PROFORMA, SAMPLE, TEST, VOID: numbers that read as a
-- credit, test or void document), so a refusal alone never shows another firm's prefix. A firm keeps the prefix it
-- already runs. Everything else in the function is 2308's. Applied like 2308: only by the V2 bootstrap's
-- administrator pass; a no-op elsewhere.
BEGIN;

DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  IF to_regprocedure('app.v2_set_invoice_number_run(text,text,bigint,integer)') IS NULL THEN
    RAISE EXCEPTION 'V2 migration 2327 requires 2308''s invoice number run';
  END IF;
  SET LOCAL ROLE jobguard_migration;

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
    -- good, so reusing it would collide with their issued numbers. H1 IV-01a: a reserved prefix (one that reads as a
    -- test, void or credit number) gets the same answer, at the same point, so the refusal never says another
    -- practice firm holds the prefix. A firm keeps the prefix it already runs.
    IF (p_prefix = ANY (ARRAY['CN', 'COPY', 'CREDIT', 'DEMO', 'DRAFT', 'PROFORMA', 'SAMPLE', 'TEST', 'VOID'])
        AND run.prefix IS DISTINCT FROM p_prefix)
      OR EXISTS (SELECT FROM app.v2_invoice_number_run x WHERE x.tenant_id = t AND x.prefix = p_prefix AND x.firm_key <> firm)
      OR EXISTS (SELECT FROM app.v2_invoice_number n WHERE n.tenant_id = t AND n.firm_key <> firm
        AND n.invoice_number LIKE p_prefix || '-%') THEN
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
