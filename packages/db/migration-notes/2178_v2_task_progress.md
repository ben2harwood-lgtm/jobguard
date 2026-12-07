# 2178 · V2-F1 builder-recorded trade progress (RED)

Takes over #953 (which used 2015 and tied progress to a crew brief revision), rebuilt on today's v2/main.

V2 bootstrap applies this after E3 (2126). Like the other V2 migrations, it does nothing unless both the
dedicated jobguard_v2_local database and the V2 firm policy exist. Ordinary fresh or upgraded databases gain no
table, policy or grant; the purchase-order audit suite asserts this. There is no backfill: a task starts with
no progress.

`app.v2_task_progress` is append-only (SELECT and INSERT only for jobguard_runtime) with FORCE RLS, job
visibility and the restrictive `v2_practice_firm` firm lock. A practice firm reads and writes only its own
jobs' rows. Foreign keys are tenant-qualified: the work plan revision the row was recorded against, and the
scope item. A task's chain is keyed by (scope item, task key), so progress survives a quote revision.
`expected_version` orders that chain, and the latest row is the task's progress. Command ids are unique per
firm (primary key `(tenant_id, command_id)`), so reusing one on another job conflicts. A replay must match the
stored request digest and actor.

Rows are observations only. They never satisfy a proof, completion, invoice or payment gate. The only reader
outside the progress card is E4's afternoon check, where a predecessor whose latest progress is Done counts as
complete, and one whose latest progress is Blocked counts as not done.

The application checks the editor with the existing `v2_work_plan_editor` helper, serialises with plan edits on
the job's quote draft lock, and refuses a task that isn't on the current effective plan, or a plan revision
that has moved on. Audit events carry references and hashes only: the note is never written in clear.

Correction strategy: forward-fix through a separately allocated migration. Never rewrite progress history.
