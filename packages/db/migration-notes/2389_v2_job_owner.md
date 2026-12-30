# 2389 · In the shared practice tenant a job must belong to a firm (JOB-OWNER, RED)

`app.job`'s firm rule (2001, 2106, 2229) gives a job to a firm through its practice owner,
or, for an import, through the importing firm. A job with neither falls through to the
rule's last arm, which lets every session read it. Every firm lock (2047 onwards) follows
`app.job`, so such a job, and every row on it, would be readable by every firm in the
shared practice tenant.

One restrictive policy for `jobguard_runtime` on `app.job`, `v2_practice_job_owner`
(FOR ALL, `USING` also checks new rows): in the shared practice tenant
(`11111111-1111-4111-8111-111111111111`) a job needs a practice owner or
`provenance = 'imported'`. So a runtime session there can't read such a job, can't insert
one, and can't update a job into or out of that state.

No runtime path writes such a job: capture is held to the shared tenant and always passes
the session's practice owner, `JobRepository.create` has no caller in either app (the
seed check scans for one), and imports, practice seeders and contractor work orders are
written by owner-run definers in their own way. A stored job of that kind, if one exists,
stays in the table for the owner roles and is hidden from every firm, so nothing is lost
and nothing leaks.

The firm rule still checks that a practice owner is the bound firm and that an import is
the importing firm's. Other tenants are unchanged. No grant, routine or stored row changes.

Applied only in the V2 database; a no-op elsewhere. Safe to run twice.

Recovery: forward fix preferred. To undo, a later migration drops the policy. No data to
restore.

Tests: `tools/v2/firm-lock/FL-JOBOWNER.checks.mjs`, run by the V2 seed suite in every part.
