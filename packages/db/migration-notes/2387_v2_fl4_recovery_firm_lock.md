# 2387 · Firm lock for the 35 money-back tables (FL-4, RED)

The practice tenant is shared by several firms, so tenant isolation alone does not keep
them apart. The recovery cases, claims, allocations, fees, messages and follow-ups were
waiting in the FL-4 pending list with no firm policy.

32 tables name their job and take the standard restrictive `v2_practice_firm` policy (2047,
2189, 2356, 2385): `FOR ALL TO jobguard_runtime`, with a join to `app.job` on
`(tenant_id, job_id)`. `app.job`'s own firm rule (2001, 2106) then decides, imported jobs
included. `job_id` is NOT NULL on all of them. Three name no job and join their own locked
parent on its full key: `recovery_follow_up_advance` and `recovery_follow_up_owner` through
`recovery_follow_up`, and `recovery_timeline_signal` through `recovery_timeline_run`.

Runtime holds SELECT, and INSERT on some; the `USING` expression also checks inserted rows.

Who else reads these tables: owner routines (`jobguard_migration`), the worker's writers and
the pilot's report and operator tools. None of them takes on runtime's policies, so none
loses a row. The worker's queued jobs hold a tenant and no
sign-in: the tenant policy already gave them no row here, and they reach these tables only
through owner routines. The backup and restore tools run as the superuser.

The slice's pending file goes, so the firm-lock guard now fails if any table loses its lock.

Applied only in the V2 database, once `app.job` has its firm policy; a no-op elsewhere. On a
fresh database the shared runner passes it by and the bootstrap applies it after its closed
list. Safe to run twice. It changes no table, grant, routine, other policy or stored row.

Recovery: forward fix preferred. To undo, a later migration drops the 35 `v2_practice_firm`
policies and puts the tables back in a pending list. No data to restore.

Tests: `tools/v2/firm-lock/FL-4.checks.mjs`, run by the V2 seed suite.
