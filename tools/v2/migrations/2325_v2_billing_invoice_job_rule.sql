-- v2-after: 2189_v2_firm_lock_money
-- V2 H1 FL-01 billing invoice job rule (migration 2325, RED firm). Loaded only by the checked V2 bootstrap, after its
-- closed list, outside the shared migration runner.
-- #1308 (2189) desktop Codex LATER: app.v2_billing_invoice_visible copied app.job's ownership CASE from 2106 instead
-- of asking the job rule itself, so a later change to who owns a job could change the job policy and leave invoices
-- on the old rule. The helper now asks app.v2_job_hidden (2106) for each job the invoice represents. The set of jobs,
-- the null guard, the owner (jobguard_migration, which keeps EXECUTE on v2_job_hidden after 2320) and the grants are
-- 2189's. No policy, table or other routine changes.
DO $v2$
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT COALESCE(
    (inet_server_port() = 5432 AND current_setting('data_directory') = '/var/lib/postgresql/data/pgdata-v2')
    OR (inet_server_port() = 56432 AND host(inet_server_addr()) = '127.0.0.1'
      AND current_setting('data_directory') LIKE '/%/.jobguard/v2/postgres'), false
  ) THEN
    RAISE EXCEPTION 'V2 migration requires the dedicated local rehearsal database';
  END IF;
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm')
    OR to_regprocedure('app.v2_job_hidden(uuid,text)') IS NULL
    OR to_regprocedure('app.v2_billing_invoice_visible(uuid,uuid,uuid,text,text)') IS NULL THEN
    RAISE EXCEPTION 'V2 migration 2325 requires 2001''s job firm policy, 2106''s job rule and 2189''s invoice helper';
  END IF;

  SET LOCAL ROLE jobguard_migration;
  -- Does the bound firm see every job an invoice represents? Its jobs are each fact's composition line jobs and each
  -- match's line job (2189). A job app.v2_job_hidden hides from the current firm hides the whole invoice; an id that
  -- names no job hides nothing, as before.
  CREATE OR REPLACE FUNCTION app.v2_billing_invoice_visible(t uuid, anchor uuid, contract uuid, src text, invoice text)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  AS $fn$
  BEGIN
    IF t IS NULL OR anchor IS NULL OR contract IS NULL OR src IS NULL OR invoice IS NULL THEN RETURN false; END IF;
    RETURN NOT EXISTS (
      SELECT 1 FROM (
        SELECT line.value->'match'->>'jobId' FROM app.billing_fact f
          CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(f.payload->'composition'->'lines') = 'array'
            THEN f.payload->'composition'->'lines' ELSE '[]'::jsonb END) AS line(value)
          WHERE f.tenant_id = t AND f.job_id = anchor AND f.client_contract_id = contract AND f.source = src
            AND f.invoice_number = invoice
        UNION
        SELECT m.line_job_id::text FROM app.billing_line_match m
          JOIN app.billing_fact f ON (f.tenant_id, f.job_id, f.client_contract_id, f.id) = (m.tenant_id, m.job_id, m.client_contract_id, m.fact_id)
          WHERE f.tenant_id = t AND f.job_id = anchor AND f.client_contract_id = contract AND f.source = src
            AND f.invoice_number = invoice) x(job_id)
      WHERE app.v2_job_hidden(t, x.job_id));
  END
  $fn$;
  REVOKE ALL ON FUNCTION app.v2_billing_invoice_visible(uuid, uuid, uuid, text, text) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION app.v2_billing_invoice_visible(uuid, uuid, uuid, text, text) TO jobguard_runtime;
END
$v2$;
