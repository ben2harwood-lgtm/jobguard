# 2389 · A job written into the shared practice tenant must have a firm (JOB-OWNER-WRITE, RED)

`app.job`'s firm rule (2001, 2106, 2229) gives a job to a firm through its practice owner,
or, for an import, through the importing firm. A job with neither belongs to no firm. Every
firm lock (2047 onwards) follows `app.job`, so such a job, and every row on it, would be no
firm's.

Two restrictive policies for `jobguard_runtime` on `app.job`:

- `v2_practice_job_owner_insert` (FOR INSERT): a row in the shared practice tenant
  (`11111111-1111-4111-8111-111111111111`) needs a practice owner or `provenance = 'imported'`.
- `v2_practice_job_owner_update` (FOR UPDATE, `USING (true)`): the same check on the new
  row. Runtime holds no UPDATE on `app.job` today, so this is for the day it does.

The firm rule already checks that a practice owner is the bound firm and that an import is
the importing firm's, so nothing else changes. Other tenants are unchanged, reads are
unchanged, and no grant, routine or stored row changes. Rows written by the database owner,
the migration role or owner-run definers are not covered (the policies name runtime only).

Applied only in the V2 database; a no-op elsewhere. Safe to run twice.

Recovery: forward fix preferred. To undo, a later migration drops the two policies. No data
to restore.

Tests: `tools/v2/firm-lock/FL-JOBOWNER.checks.mjs`, run by the V2 seed suite in every part.
