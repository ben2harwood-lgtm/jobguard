# 2356 · Firm lock for supplier documents and their figures (SUP-LOCK, RED)

The practice tenant is shared by several firms, so tenant isolation alone does not keep
them apart. `supplier_document`, `supplier_document_version`, `supplier_document_intake`,
`supplier_fact_proposal` and `supplier_fact_revision` were waiting in the FL-5 pending
list with no firm policy. #1324 carried the lock beside forwarded-file storage and was
closed, so it never landed. 2356 carries only the lock.

Each table takes the standard restrictive `v2_practice_firm` policy (2047, 2189): `FOR ALL
TO jobguard_runtime`, with a join to `app.job` on `(tenant_id, job_id)`. `app.job`'s own firm
rule (2001, 2106) then decides, imported jobs included. Runtime holds only SELECT and
INSERT on the five tables; the `USING` expression also checks inserted rows.

The tables leave `tools/v2/firm-lock/pending/FL-5.json`, so the firm-lock guard now fails
if any of them loses its lock. The rest of FL-5 stays pending.

Security definer routines run as their owner and are not covered by this policy.

Applied only in the V2 database, once `app.job` has its firm policy; a no-op elsewhere. On a
fresh database the shared runner passes it by and the bootstrap applies it after its closed
list. Safe to run twice. It changes no
grant, routine, other policy or stored row.

Recovery: forward fix preferred. To undo, a later migration drops the five
`v2_practice_firm` policies and puts the tables back in the pending list. No data to restore.

Tests: `tools/v2/firm-lock/FL-SUP.checks.mjs`, run by the V2 seed suite.
