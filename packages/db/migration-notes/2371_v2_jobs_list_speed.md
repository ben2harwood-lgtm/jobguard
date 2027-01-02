# 2371 · The jobs list reads only the firm's own jobs

The jobs list (`JobPartiesRepository.list`) took about 9 seconds with 20,000 other firms'
jobs in the shared practice tenant, even for a firm with 21 jobs. `app.job` had no index on
its owner, so each read scanned the table and ran the firm lock on every row.

2371 adds two partial indexes on `app.job`:

- `v2_job_practice_owner` (tenant, owner digest), for a firm's own jobs;
- `v2_job_imported` (tenant, id), for imported jobs, which have no owner digest of their own.

The list query in the same change starts from the firm's own jobs and looks up `app.job` once
for each (`OFFSET 0` stops the planner choosing a scan of every firm's jobs instead). The rows and their order are the same. Policies, grants and routines are unchanged, and
the firm lock still checks every row returned.

Applied only in the V2 database; a no-op elsewhere. Safe to run twice (`IF NOT EXISTS`). An
ordinary `CREATE INDEX` holds writes to `app.job` while it builds, well under a second at pilot
size.

Rollback: `DROP INDEX app.v2_job_practice_owner, app.v2_job_imported;`. Nothing depends on them
but speed.

Test (`tools/v2/seed.integration.test.mjs`): "Jobs list: other firms' jobs" adds 3,000 jobs for
another firm, checks this firm's list is unchanged, and checks from the query's own plan that
the database did not read the other firm's jobs.
