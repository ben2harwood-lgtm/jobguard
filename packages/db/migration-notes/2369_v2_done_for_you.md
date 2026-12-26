# 2369 · DFY-1 "Done for you today"

An insert-only record of work the app's own code did for a job, so Today can say what it did
without anyone pressing a button. Four kinds only, no free text: `prices_filled` (lines priced
from the firm's price list on a saved quote, with a count), `plan_drafted` (a work plan drafted by
rule from the quote), `stage_due` (a date stage moved to due on its date) and `friday_drafted`
(this week's update drafted and saved, once per job and week).

- `app.v2_done_for_you`: FORCE RLS. Runtime may only SELECT, through its tenant policy and the
  RESTRICTIVE `v2_practice_firm` policy that follows the job's firm (as 2142 does). Unique on
  (tenant, kind, source), so a retry of the same work writes nothing.
- `app.v2_record_done_for_you(t, j, k, source, n)`: the only writer. SECURITY DEFINER owned by
  `jobguard_migration`, EXECUTE granted to runtime only. It refuses a tenant other than the bound
  one, and a job the bound firm can't see (`app.v2_job_hidden`), with the same 42501 a missing job
  would get. FORCE RLS applies to the owner, so its INSERT policy repeats both checks (the request-bound tenant and `app.v2_job_hidden`). It uses no ON CONFLICT, which would need an owner read policy; a retry is answered by the unique key on (tenant, job, source), so a source used on another job never hides a line, and a missing job fails its foreign key (the same refusal as a hidden one) rather than answering "duplicate".
- Lines are written in the same transaction as the work, so a rollback leaves no line.
- V2 database only (`jobguard_v2_local` with the 2142 firm policy on `app.job`); a no-op elsewhere.
  The TypeScript writer skips when the routine is absent.
