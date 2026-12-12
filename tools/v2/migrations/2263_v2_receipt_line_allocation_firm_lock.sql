-- V2 FL-03 receipt line allocation firm lock (migration 2263). Loaded only by the checked V2 bootstrap, outside the
-- shared migration runner. V2's linked practice firms share one backing tenant, so tenant RLS doesn't separate them.
-- app.contractor_receipt_line_allocation holds one line of a contractor receipt's allocation run: its run's anchor job
-- (job_id) and the job the line is for (line_job_id), which can be another job under the same client contract. The
-- anchor-job template alone would show a firm a line for a job it can't see, so, as 2189 does for billing_line_match:
--   v2_practice_firm         the standard job join (the firm-lock guard checks it);
--   v2_practice_firm_invoice the line's run must be visible (2189's run policy: the whole invoice is the firm's)
--                            AND the line's own line_job_id job must be visible.
-- Policies are created only when missing; no grants (runtime keeps SELECT only), other policies or main migrations change.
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
    OR NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.billing_allocation_run'::regclass
      AND polname = 'v2_practice_firm_invoice') THEN
    RAISE EXCEPTION 'V2 migration 2263 requires 2001''s job firm policy and 2189''s allocation run invoice policy';
  END IF;

  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.contractor_receipt_line_allocation'::regclass
      AND polname = 'v2_practice_firm') THEN
    CREATE POLICY v2_practice_firm ON app.contractor_receipt_line_allocation AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.job j WHERE (j.tenant_id,j.id)
        = (contractor_receipt_line_allocation.tenant_id,contractor_receipt_line_allocation.job_id)));
  END IF;
  IF NOT EXISTS (SELECT FROM pg_policy WHERE polrelid = 'app.contractor_receipt_line_allocation'::regclass
      AND polname = 'v2_practice_firm_invoice') THEN
    CREATE POLICY v2_practice_firm_invoice ON app.contractor_receipt_line_allocation AS RESTRICTIVE FOR ALL TO jobguard_runtime
      USING (EXISTS (SELECT FROM app.billing_allocation_run r WHERE (r.tenant_id,r.job_id,r.id)
          = (contractor_receipt_line_allocation.tenant_id,contractor_receipt_line_allocation.job_id,contractor_receipt_line_allocation.run_id))
        AND EXISTS (SELECT FROM app.job j WHERE (j.tenant_id,j.id)
          = (contractor_receipt_line_allocation.tenant_id,contractor_receipt_line_allocation.line_job_id)));
  END IF;
END
$v2$;
