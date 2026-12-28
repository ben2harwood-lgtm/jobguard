# 2355 · Close-out and receipt routines check the firm, not just the tenant (RED: firm, V2-FL-SWEEP-1)

A late V2 migration (it runs after the closed bootstrap list, in number order). It does nothing unless both the
dedicated jobguard_v2_local database and the V2 firm policy on app.job exist, so ordinary databases are unchanged.

Practice firms share one backing tenant. The definer sweep after FL-FX (2352) probed main's close-out and receipt
routines with two practice firms, with firm A's job in the state each needs (an issued final invoice with a receipt
on a locked account, and an open final account). Five runtime-callable SECURITY DEFINER routines check only the tenant:

| Routine | Firm B on firm A's job, before 2355 |
| --- | --- |
| `record_practice_customer_receipt` (9 args) | recorded a payment |
| `reverse_practice_customer_receipt` (7 args) | reversed firm A's payment |
| `record_final_account_disposition` | recorded a disposition on an open account; told a locked account from a missing job |
| `read_final_account_lock_verification` | returned firm A's lock snapshot |
| `issue_practice_customer_credit_note` | told firm A's invoice from a missing one |

Every app caller checks the firm first (`PracticeAccess.job`), so no route reached them; this is the database's own
second lock.

- Each routine keeps its current definition (read with `pg_get_functiondef`), owner, settings and grants. One line is
  added just before its first job, invoice, payment or lock lookup: `IF app.v2_job_hidden(p_tenant,p_job::text) THEN
  RAISE EXCEPTION '<the routine's own not-found error>'`. That is app.job's firm rule from 2106, the same one the
  restrictive `v2_practice_firm` policy applies. Runtime can't call `v2_job_hidden` (2320); these definers are owned by
  `jobguard_migration`, which can.
- Another firm's job then reads exactly as a missing one, with the error each routine already raises.
- If the anchor line has changed, the migration stops (`V2_FL_SWEEP_1_ANCHOR_CHANGED`) rather than guess. A routine
  that already carries the line is left alone, so the file is safe to run twice.
- Already safe and unchanged: `lock_final_account`, `issue_lock_bound_customer_invoice`,
  `issue_practice_customer_invoice` (they refuse firm B the same as a missing job). The six-argument
  `reverse_practice_customer_receipt` is not runtime-callable and is unchanged.

Proof (seed, FL-SWEEP-1 checks): the receipt, disposition and lock/credit checks fail on v2/main without 2355 and pass
with it; the already-safe check passes on both.
