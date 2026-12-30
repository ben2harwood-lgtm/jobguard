# 2388 · Firm lock for supplier matching, the bank feed, the inbox, practice runs and evidence holds (FL-5, RED)

The practice tenant is shared by several firms, so tenant isolation alone does not keep
them apart. These 30 tables were waiting in the FL-5 pending list with no firm policy.

25 tables name their job and take the standard restrictive `v2_practice_firm` policy (2047,
2189, 2356, 2385): `FOR ALL TO jobguard_runtime`, with a join to `app.job` on
`(tenant_id, job_id)`. `job_id` is NOT NULL on all of them. Five name no job and join every
job-bound parent, locked too, on its full key: `sandbox_work`, `sandbox_run_event` and
`sandbox_adapter_receipt` through `sandbox_run` (the receipt through `sandbox_work` as well),
`worm_attempt` through `worm_command`, and `northside_action_attribution` through its upload
and its evidence file.

`northside_action_attribution` belongs to an Enterprise practice run. 0167 refuses to record
one in this database, so the table is empty here, and a row names an upload or an evidence
file, never both, so runtime would read none of it. Enterprise is unchanged.

Runtime holds SELECT, and INSERT on some; the `USING` expression also checks inserted rows.
Lists that leave practice runs out (`NOT EXISTS` over `sandbox_run`) are unchanged: a hidden
run always belongs to a job the same rule already hides.

Who else reads these tables: owner routines (`jobguard_migration`), the worker's writers, the
evidence-hold executor and the pilot's report and operator tools. None of them takes on
runtime's policies, so none loses a row. The worker's queued jobs hold a tenant and no
sign-in: the tenant policy already gave them no row here, and they reach these tables only
through owner routines. Backup and restore run as the superuser.

A watchdog command id belongs to one job for the whole tenant, and `watchdog.ts` looks it up in
the stores as runtime. With another firm's rows hidden, a stored row that never got its claim
(one from before the claim table) would no longer hold its id. `app.v2_watchdog_command_elsewhere`
reads the stores as their owner and answers one thing: whether a row on another job holds this id.
It names no job and no firm, and says no to
a question about another firm's job, so it can't confirm which job holds an id. `stage_completion` is left out: its owner can't read it, and
`proof.complete` claims its id before it writes.

The slice's pending file goes, so the firm-lock guard now fails if any table loses its lock.

Applied only in the V2 database, once `app.job` has its firm policy; a no-op elsewhere. On a
fresh database the shared runner passes it by and the bootstrap applies it after its closed
list. Safe to run twice. It changes no table, table grant, existing routine, other policy or stored row.

Recovery: forward fix preferred. To undo, a later migration drops the 30 `v2_practice_firm`
policies and the function, and puts the tables back in a pending list. No data to restore.

Tests: `tools/v2/firm-lock/FL-5.checks.mjs`, run by the V2 seed suite.
