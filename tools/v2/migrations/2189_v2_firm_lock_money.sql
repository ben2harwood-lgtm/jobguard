-- Loaded only by the checked V2 bootstrap, outside the shared migration runner.
DO $v2$
DECLARE
  routine regprocedure;
  definition text;
  relation regclass;
  demo_literal text := quote_literal('jobguard_synthetic_demo');
  v2_literal text := quote_literal('jobguard_v2_local');
BEGIN
  -- Bootstrap first verifies the exact directory and system ID for this checkout.
  IF current_database() <> 'jobguard_v2_local' OR NOT COALESCE(
    (inet_server_port() = 5432 AND current_setting('data_directory') = '/var/lib/postgresql/data/pgdata-v2')
    OR (inet_server_port() = 56432 AND host(inet_server_addr()) = '127.0.0.1'
      AND current_setting('data_directory') LIKE '/%/.jobguard/v2/postgres'), false
  ) THEN
    RAISE EXCEPTION 'V2 migration requires the dedicated local rehearsal database';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm') THEN
    RAISE EXCEPTION 'V2 migration 2189 requires 2001''s job firm policy';
  END IF;

  FOREACH relation IN ARRAY ARRAY[
    'app.billing_allocation_run',
    'app.billing_application_event',
    'app.billing_export_batch',
    'app.billing_export_delivery',
    'app.billing_export_line',
    'app.billing_fact',
    'app.billing_line_match',
    'app.billing_quarantine',
    'app.billing_status_import',
    'app.cap_snapshot',
    'app.closeout_answer',
    'app.extra_approval_outcome',
    'app.extra_approval_request',
    'app.extra_approval_revision_binding',
    'app.extra_approval_step_fact',
    'app.extra_client_link',
    'app.extra_duplicate_link',
    'app.extra_escalation_fact',
    'app.extra_event',
    'app.extra_order_line_link',
    'app.extra_origin',
    'app.extra_pack_artifact',
    'app.extra_pricing_basis',
    'app.extra_sor_revision',
    'app.fee_illustration_source',
    'app.final_account_draft',
    'app.final_account_invoice_binding',
    'app.final_account_invoiced_line',
    'app.final_account_line',
    'app.final_account_lock',
    'app.final_account_lock_check',
    'app.final_account_revision',
    'app.final_account_scope_disposition'
  ]::regclass[] LOOP
    IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = relation AND polname = 'v2_practice_firm') THEN
      EXECUTE format('CREATE POLICY v2_practice_firm ON %s AS RESTRICTIVE FOR ALL TO jobguard_runtime
        USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id,j.id)=(%s.tenant_id,%s.job_id)))',
        relation, relation, relation);
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.extra_client_link_closure'::regclass AND polname = 'v2_practice_firm') THEN
    CREATE POLICY v2_practice_firm ON app.extra_client_link_closure AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.extra_client_link l WHERE (l.tenant_id,l.id)=(extra_client_link_closure.tenant_id,extra_client_link_closure.link_id)));
  END IF;

  -- Desktop P1 on 539c9ffd: a contractor invoice may be anchored on one job and carry lines for other jobs under
  -- the same client contract (billing_line_match.line_job_id, and billing_fact.payload's composition, which holds
  -- every line's job and amounts; the allocation run's projection holds the same line amounts). The anchor-job lock
  -- above is not enough when those jobs belong to different practice firms. A second restrictive policy,
  -- v2_practice_firm_invoice, requires every job the invoice represents to be visible to the bound firm. It sits
  -- beside v2_practice_firm, which keeps the standard job join the firm-lock guard checks.
  SET LOCAL ROLE jobguard_migration;

  -- Does the bound firm see every job an invoice represents? An invoice is (anchor job, client contract, source,
  -- invoice number); its jobs are each fact's composition line jobs and each match's line job. Definer, so it sees
  -- every firm's facts and matches without their own policies (no recursion); it reads only and returns a boolean
  -- about the current firm. The job rule is app.job's v2_practice_firm as 2106 left it (the same CASE as 2106's
  -- app.v2_capture_source_one_firm); a job the rule hides makes the whole invoice hidden.
  CREATE OR REPLACE FUNCTION app.v2_billing_invoice_visible(t uuid, anchor uuid, contract uuid, src text, invoice text)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  BEGIN
    IF t IS NULL OR anchor IS NULL OR contract IS NULL OR src IS NULL OR invoice IS NULL THEN RETURN false; END IF;
    RETURN NOT EXISTS (
      SELECT 1 FROM app.job j
      WHERE j.tenant_id = t AND j.id::text IN (
        SELECT line.value->'match'->>'jobId' FROM app.billing_fact f
          CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(f.payload->'composition'->'lines') = 'array'
            THEN f.payload->'composition'->'lines' ELSE '[]'::jsonb END) AS line(value)
          WHERE f.tenant_id = t AND f.job_id = anchor AND f.client_contract_id = contract AND f.source = src
            AND f.invoice_number = invoice
        UNION
        SELECT m.line_job_id::text FROM app.billing_line_match m
          JOIN app.billing_fact f ON (f.tenant_id, f.job_id, f.client_contract_id, f.id) = (m.tenant_id, m.job_id, m.client_contract_id, m.fact_id)
          WHERE f.tenant_id = t AND f.job_id = anchor AND f.client_contract_id = contract AND f.source = src
            AND f.invoice_number = invoice)
      AND NOT (CASE WHEN j.practice_session_digest IS NOT NULL
          THEN coalesce(app.current_firm_profile_key() = 'practice:' || j.practice_session_digest, false)
        WHEN j.provenance = 'imported' AND j.tenant_id = '11111111-1111-4111-8111-111111111111'::uuid
          THEN app.v2_firm_owns_imported_job(j.tenant_id, j.id)
        ELSE true END));
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_billing_invoice_visible(uuid, uuid, uuid, text, text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_billing_invoice_visible(uuid, uuid, uuid, text, text) TO jobguard_runtime;

  -- The fact and the allocation run name their invoice directly. A match needs its fact and its own line job; a
  -- quarantine row needs its fact; an application event needs its run. Those reads go through the parents' policies.
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.billing_fact'::regclass AND polname = 'v2_practice_firm_invoice') THEN
    CREATE POLICY v2_practice_firm_invoice ON app.billing_fact AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (app.v2_billing_invoice_visible(tenant_id, job_id, client_contract_id, source, invoice_number));
  END IF;
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.billing_allocation_run'::regclass AND polname = 'v2_practice_firm_invoice') THEN
    CREATE POLICY v2_practice_firm_invoice ON app.billing_allocation_run AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (app.v2_billing_invoice_visible(tenant_id, job_id, client_contract_id, source, invoice_number));
  END IF;
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.billing_line_match'::regclass AND polname = 'v2_practice_firm_invoice') THEN
    CREATE POLICY v2_practice_firm_invoice ON app.billing_line_match AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.billing_fact f WHERE (f.tenant_id,f.job_id,f.client_contract_id,f.id)
          = (billing_line_match.tenant_id,billing_line_match.job_id,billing_line_match.client_contract_id,billing_line_match.fact_id))
        AND EXISTS (SELECT FROM app.job j WHERE (j.tenant_id,j.id)=(billing_line_match.tenant_id,billing_line_match.line_job_id)));
  END IF;
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.billing_quarantine'::regclass AND polname = 'v2_practice_firm_invoice') THEN
    CREATE POLICY v2_practice_firm_invoice ON app.billing_quarantine AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.billing_fact f WHERE (f.tenant_id,f.job_id,f.client_contract_id,f.id)
          = (billing_quarantine.tenant_id,billing_quarantine.job_id,billing_quarantine.client_contract_id,billing_quarantine.fact_id)));
  END IF;
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.billing_application_event'::regclass AND polname = 'v2_practice_firm_invoice') THEN
    CREATE POLICY v2_practice_firm_invoice ON app.billing_application_event AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.billing_allocation_run r WHERE (r.tenant_id,r.job_id,r.id)
          = (billing_application_event.tenant_id,billing_application_event.job_id,billing_application_event.run_id)));
  END IF;
END
$v2$;
