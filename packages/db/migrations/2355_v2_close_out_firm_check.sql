-- V2-FL-SWEEP-1 (migration 2355). The definer sweep after FL-FX (2352) probed main's close-out and receipt routines
-- with two practice firms. Practice firms share one backing tenant, and five runtime-callable SECURITY DEFINER routines
-- check only the tenant, so at database level they acted or answered for another firm's job:
--   app.record_practice_customer_receipt (9 args)    recorded a payment on another firm's invoice
--   app.reverse_practice_customer_receipt (7 args)   reversed another firm's payment
--   app.record_final_account_disposition             recorded a line disposition on another firm's open final account
--   app.read_final_account_lock_verification         returned another firm's lock snapshot
--   app.issue_practice_customer_credit_note          told another firm's invoice from a missing one
-- Every app caller checks the firm first (PracticeAccess.job), so this is the database's own second lock.
-- Each routine keeps its current definition, owner, settings and grants; one line is added just before its first job
-- or invoice lookup, applying app.job's firm rule (app.v2_job_hidden, 2106). Another firm's job then reads as missing,
-- with the error each routine already raises for a job, invoice, payment or lock that doesn't exist.
BEGIN;

DO $v2$
DECLARE
  item record;
  definition text;
  guard text;
BEGIN
  -- to_regclass, not a literal cast: a database with no app.job is skipped instead of failing (outside review P2).
  IF current_database() <> 'jobguard_v2_local' OR NOT EXISTS (
    SELECT FROM pg_policy WHERE polrelid = to_regclass('app.job') AND polname = 'v2_practice_firm'
  ) THEN
    RETURN;
  END IF;

  FOR item IN SELECT * FROM (VALUES
    ('app.record_practice_customer_receipt(uuid,uuid,uuid,uuid,uuid,date,bigint,text,text)',
     ' IF NOT EXISTS(SELECT 1 FROM app.customer_invoice WHERE tenant_id=p_tenant AND job_id=p_job AND id=p_invoice AND synthetic) THEN',
     'INVOICE_NOT_FOUND'),
    ('app.reverse_practice_customer_receipt(uuid,uuid,uuid,uuid,uuid,uuid,text)',
     ' IF NOT EXISTS(SELECT 1 FROM app.customer_payment p JOIN app.customer_invoice i',
     'PAYMENT_NOT_FOUND'),
    ('app.record_final_account_disposition(uuid,uuid,uuid,uuid,uuid,text)',
     ' PERFORM 1 FROM app.job WHERE tenant_id=p_tenant AND id=p_job FOR UPDATE;',
     'JOB_NOT_FOUND'),
    ('app.read_final_account_lock_verification(uuid,uuid)',
     ' SELECT * INTO l FROM app.final_account_lock WHERE tenant_id=p_tenant AND job_id=p_job;',
     'FINAL_ACCOUNT_LOCK_REQUIRED'),
    ('app.issue_practice_customer_credit_note(uuid,uuid,uuid,uuid,uuid,bigint,text,text)',
     ' SELECT * INTO inv FROM app.customer_invoice WHERE tenant_id=p_tenant AND job_id=p_job AND id=p_invoice;',
     'INVOICE_NOT_FOUND')
  ) AS t(signature, anchor, refusal)
  LOOP
    definition := pg_get_functiondef(item.signature::regprocedure);
    guard := ' -- V2-FL-SWEEP-1: app.job''s firm rule; another firm''s job reads as missing.' || chr(10) ||
      ' IF app.v2_job_hidden(p_tenant,p_job::text) THEN RAISE EXCEPTION ''' || item.refusal || '''; END IF;' || chr(10);
    -- Safe to run twice: a routine that already carries the exact guard, once, right before its anchor, is left alone.
    -- The marker without that exact guard in that place means the body changed since, so it fails rather than being
    -- skipped (outside review P2: the comment alone used to be enough to skip).
    IF array_length(string_to_array(definition, guard || item.anchor), 1) = 2
       AND array_length(string_to_array(definition, '-- V2-FL-SWEEP-1:'), 1) = 2 THEN
      CONTINUE;
    END IF;
    IF strpos(definition, '-- V2-FL-SWEEP-1:') > 0 THEN
      RAISE EXCEPTION 'V2_FL_SWEEP_1_GUARD_CHANGED: %', item.signature;
    END IF;
    IF array_length(string_to_array(definition, item.anchor), 1) <> 2 THEN
      RAISE EXCEPTION 'V2_FL_SWEEP_1_ANCHOR_CHANGED: %', item.signature;
    END IF;
    EXECUTE replace(definition, item.anchor, guard || item.anchor);
  END LOOP;
END
$v2$;

COMMIT;
