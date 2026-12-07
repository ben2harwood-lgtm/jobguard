# 2190 · V2-E6 apply and tell (RED)

V2 bootstrap applies this after E2 (2158/2159). Like the other V2 migrations, it does nothing unless both the
dedicated jobguard_v2_local database and the V2 firm policy exist. Ordinary fresh or upgraded databases gain no table,
policy or grant; the purchase-order audit suite asserts this. There is no backfill.

`app.v2_swap_tell` holds one row per applied afternoon-check swap. It is written in the same transaction as the two
work-plan edits, the crew brief updates and the customer's access question, so either all of them happen or none.
The primary key `(tenant_id, command_id)` is the replay rule: the same command again returns the stored outcome and
writes, briefs and sends nothing more; the same id with a different command, actor or job conflicts. A second
unique key allows one apply per plan version. The table is append-only (SELECT and INSERT only for
jobguard_runtime) with FORCE RLS, job visibility and the restrictive `v2_practice_firm` firm lock.

The outcome column holds ids, versions and counts only: no question, task title, brief text or address. The
question itself lives in E1's open fact and E2's reply request, which keep their own rules (customer address from
the job's party record, practice catcher only). Audit events carry ids and counts only.

Correction strategy: forward-fix through a separately allocated migration. Never rewrite recorded swaps.
