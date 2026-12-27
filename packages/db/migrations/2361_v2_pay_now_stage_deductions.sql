-- v2-after: 2322_v2_stage_invoice
-- Q149B-PAYNOW (RED money, customer-facing). The customer's practice pay-now page works its amount out as the
-- invoice's total less credits and receipts. On V2 a final invoice also takes off the stage invoices already issued
-- for its job (2322's app.v2_final_invoice_deduction), so the page asked the customer for that money twice.
-- Here identity.customer_practice_pay_now takes those rows off too, as the builder's own money views do.
--
-- A customer's session has no bound firm, so 2322's owner policy shows this reader no deductions at all and the
-- amount would stay wrong with no error. The added policy is main's own billing rule (0765, lp11_customer_billing_read
-- on the invoice, credits and receipts): only inside a signed-in customer's billing read, and only for that one job.
-- Main's databases are unchanged. The builder's own preview (0648) still refuses to run on V2.
BEGIN;

DO $v2$
DECLARE
  body text;
  anchor constant text := E'''balancePence'',greatest(0,i.total_pence\n';
  deduction constant text := E'  -coalesce((SELECT sum(x.net_pence+x.tax_pence) FROM app.v2_final_invoice_deduction x WHERE x.tenant_id=t AND x.job_id=j AND x.final_invoice_id=i.id),0)\n';
BEGIN
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = 'app.job'::regclass AND polname = 'v2_practice_firm'
  ) OR to_regclass('app.v2_final_invoice_deduction') IS NULL
    OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RETURN;
  END IF;
  SET LOCAL ROLE jobguard_migration;

  DROP POLICY IF EXISTS lp11_customer_billing_read ON app.v2_final_invoice_deduction;
  CREATE POLICY lp11_customer_billing_read ON app.v2_final_invoice_deduction FOR SELECT TO jobguard_migration
    USING (tenant_id = app.lp11_customer_tenant('billing_job', job_id));

  -- CREATE OR REPLACE keeps the owner, config and grants.
  SELECT pg_get_functiondef('identity.customer_practice_pay_now(uuid,uuid,uuid,text)'::regprocedure) INTO body;
  IF position(deduction IN body) = 0 THEN -- already added: running 2361 twice changes nothing
    IF array_length(string_to_array(body, anchor), 1) <> 2 THEN
      RAISE EXCEPTION '2361: the balance must appear exactly once in the customer pay-now routine';
    END IF;
    EXECUTE replace(body, anchor, anchor || deduction);
  END IF;
END
$v2$;
COMMIT;
