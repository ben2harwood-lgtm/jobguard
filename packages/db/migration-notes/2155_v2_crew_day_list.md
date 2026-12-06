# 2155 · V2-E8 tomorrow's crew lists (RED)

V2 bootstrap applies this after K3 (2142). Like the other V2 migrations, it does nothing unless both the dedicated
jobguard_v2_local database and the V2 firm policy exist. Ordinary fresh or upgraded databases gain no table, policy
or grant; the purchase-order audit suite asserts this. There is no backfill.

`app.v2_crew_day_list` holds one row per crew record, job and workday: the list sent at 6pm (London) to the local
practice catcher. The primary key `(tenant_id, job_id, crew_id, workday)` is the idempotency rule: a re-run, or two
runs racing, sends each list once. The table is append-only (SELECT and INSERT only for jobguard_runtime) with FORCE
RLS, job visibility and the restrictive `v2_practice_firm` firm lock, so a practice firm reads and sends only its own
jobs' lists. The recipient check allows practice catcher addresses only (an invented `.invalid` mailbox or an Ofcom
drama number); the application also checks the catcher's own allow-list before inserting.

The message is built only from the job's current D4 crew briefs (no quote wording, price or value). A list whose
brief is out of date is not sent. Audit events carry the crew record id, the workday and the message hash only.

Correction strategy: forward-fix through a separately allocated migration. Never rewrite sent lists.
