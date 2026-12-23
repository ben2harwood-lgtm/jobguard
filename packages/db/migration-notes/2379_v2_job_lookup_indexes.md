# 2379 · Find one job's rows by the job

50 of the tables behind the firm lock carry a job but had no index that starts with it. Finding one job's rows read every
firm's rows in the shared practice tenant and ran the firm lock on each. With 20,000 other firms' jobs that was 1 to 3 seconds
on some job pages (the quote's send record, chasing, snags, measurements).

2379 adds one index, `v2_job_of_<table>` (tenant, job), to each of the 50. Policies, grants, routines and rows are unchanged.
`app.v2_customer_link_issuer` is the one such table left out: its
owner may not create anything in the schema, and it is read by link, not by job.

Applied only in the V2 database; a no-op elsewhere. Safe to run twice (`IF NOT EXISTS`). An ordinary `CREATE INDEX` holds
writes to its table while it builds: under a second each at pilot size.

Rollback: drop the indexes named `v2_job_of_...`. Nothing depends on them but speed.

Test (`tools/v2/seed.integration.test.mjs`): "Job lookups" checks each index is there and valid, that a second run changes
nothing, and that five of the tables give the same rows for a firm's jobs by the index as by reading the whole table.
