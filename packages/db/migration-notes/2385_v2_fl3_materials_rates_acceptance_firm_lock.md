# 2385 · Firm lock for material requirements, rate observations and acceptance operation uses (FL-3A, RED)

The practice tenant is shared by several firms, so tenant isolation alone does not keep
them apart. `material_requirement`, `rate_book_observation` and
`activation_acceptance_operation_use` were waiting in the FL-3 pending list with no firm
policy. A pilot firm's own quote and acceptance commands write them, so they are locked
ahead of the rest of FL-3.

Each table takes the standard restrictive `v2_practice_firm` policy (2047, 2189, 2356):
`FOR ALL TO jobguard_runtime`, with a join to `app.job` on `(tenant_id, job_id)`. `app.job`'s
own firm rule (2001, 2106) then decides, imported jobs included. Runtime holds SELECT and
INSERT on the first two and SELECT only on the third; the `USING` expression also checks
inserted rows. `job_id` is NOT NULL on all three.

Reads that span jobs inside the tenant (rate suggestions over past observations, the
evidence pack and recovery case material checks) now see only the signed-in firm's jobs,
which is what they mean.

The tables leave `tools/v2/firm-lock/pending/FL-3.json`, so the firm-lock guard now fails
if any of them loses its lock. The rest of FL-3 stays pending.

Security definer routines run as their owner and are not covered by this policy.

Applied only in the V2 database, once `app.job` has its firm policy; a no-op elsewhere. On a
fresh database the shared runner passes it by and the bootstrap applies it after its closed
list. Safe to run twice. It changes no grant, routine, other policy or stored row.

Recovery: forward fix preferred. To undo, a later migration drops the three
`v2_practice_firm` policies and puts the tables back in the pending list. No data to restore.

Tests: `tools/v2/firm-lock/FL-3A.checks.mjs`, run by the V2 seed suite.
