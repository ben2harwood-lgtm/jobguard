# 2345 · The firm's practice job (CW-22 guided first job)

A new firm can try the app on a practice job: a sample voice note becomes a draft, the builder
checks the prices and previews the quote. That job lives in the firm's own records, so 2345 marks
it, and the mark keeps it from ever reaching a customer or counting.

- `app.v2_practice_job` (tenant, job, firm_key, actor, marked_at): one row per marked job.
  Firm-keyed like 2303 and firm-locked (`v2_practice_firm` joins `app.job`). FORCE RLS.
  Runtime can SELECT its own firm's rows and nothing else; no direct writes.
- `app.v2_mark_practice_job(job, actor)`: SECURITY DEFINER, EXECUTE for runtime. Marks one of the
  current firm's own jobs, after locking the job row. Refuses `PRACTICE_JOB_REFUSED` for another
  firm's job, and `PRACTICE_JOB_ALREADY_USED` once the job has been sent, linked, accepted,
  started or had an extra approved, or is past `quoting`. Marking again changes nothing. A mark is
  never taken off.
- `app.v2_practice_job_guard()`: BEFORE INSERT trigger on `quote_send`, `customer_portal_grant`,
  `quote_acceptance`, `acceptance_event`, `job_activation` and `variation_approval`. Refuses
  `PRACTICE_JOB_NOT_SENT` for a marked job, whichever route or worker writes the row. So the job's
  lifecycle, trial, fees and invoice numbers are never touched.

The screens read the mark through `/api/jobs` (`practice: true`) and leave the job out of Today
and Money. Extras and the final account in the guide are practice screens kept in the browser
(planner amendment, 18 Dec): extras belong to a started job and a practice job never starts.

Applied only in the V2 database; a no-op elsewhere. Safe to run twice (IF NOT EXISTS, DROP/CREATE
POLICY and TRIGGER, CREATE OR REPLACE FUNCTION).

Rollback: forward-fix preferred. To undo, drop the six triggers, the two functions and the table;
no other table holds a reference to it.

Tests: the three "CW-22" tests in `tools/v2/seed.integration.test.mjs` (HTTP mark, refusals,
firm B, the guard on all six tables, insert-only, rerun) and `tools/v2/firm-lock/FL-CW22.checks.mjs`.
