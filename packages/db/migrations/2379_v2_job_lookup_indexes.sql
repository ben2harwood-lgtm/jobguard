-- Pilot speed (migration 2379). 50 of the tables a job's pages read had no index on the job, so finding one job's rows
-- read every firm's, and ran the firm lock on each: 1 to 3 seconds a page with 20,000 other jobs. One index each.
-- Same rows, same locks: no policy, grant, routine or row changes.
-- v2-after: 2247_v2_variation_spoken_capture, 2322_v2_stage_invoice
-- Main: no-op. Tests: "Job lookups" in tools/v2/seed.integration.test.mjs.
BEGIN;
DO $v2$
DECLARE
  name text;
BEGIN
  -- The shared runner reaches this file first on a new database, before the V2 tables exist; the V2 start runs it again.
  IF current_database() <> 'jobguard_v2_local' OR to_regclass('app.snag_command') IS NULL OR to_regclass('app.v2_chase_log') IS NULL
    OR to_regclass('app.v2_variation_capture') IS NULL OR to_regclass('app.v2_final_invoice_deduction') IS NULL THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;
  FOREACH name IN ARRAY ARRAY[
    'billing_application_event', 'billing_export_delivery', 'billing_line_match', 'billing_quarantine',
    'closeout_answer', 'contractor_receipt_line_allocation', 'customer_invoice_evidence', 'customer_payment_reversal',
    'evidence_pack_attachment_approval', 'extra_approval_outcome', 'extra_approval_step_fact', 'extra_client_link',
    'extra_escalation_fact', 'extra_event', 'extra_order_line_link', 'extra_pack_artifact',
    'extra_pricing_basis', 'final_account_proof', 'job_assignment', 'proof_application_response',
    'proposal_line', 'proposal_review_line', 'proposal_review_line_parent', 'proposal_review_question',
    'quote_line', 'quote_send', 'scope_lineage', 'scope_progress',
    'signed_evidence_export', 'snag_command', 'snag_event', 'snag_photo',
    'snag_photo_upload', 'snag_revision', 'synthetic_evidence_original', 'v2_chase_command',
    'v2_chase_log', 'v2_final_invoice_deduction', 'v2_inbound_item',
    'v2_quote_section', 'v2_snag_agreed', 'v2_snag_event_person', 'v2_snag_owner',
    'v2_stage_invoice_payment', 'v2_variation_capture', 'variation_approval', 'variation_rate_observation',
    'variation_rejection', 'variation_withdrawal', 'watchdog_command_identity'
  ] LOOP
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON app.%I (tenant_id, job_id)', 'v2_job_of_' || name, name);
  END LOOP;
  RESET ROLE;
END
$v2$;
COMMIT;
