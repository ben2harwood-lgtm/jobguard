# 2350 · FM-M1 pilot usage counters

Adds `app.v2_pilot_event`, an insert-only list of what pilot firms do, so the 3 Jan pilot gates
can be read per firm with `tools/v2/pilot-report.mjs`. It holds a firm key, the recording role,
the actor membership (builder rows only), the job, a hashed session reference, a day count and a
draft revision. No free text, names, amounts or contents, and nothing leaves the server.

Events: `job_started`, `job_reopened` (a job opened in a later session than the one that started
it), `second_job_started` (with whole days since the first job's acceptance), `help_needed`
(operator-recorded assist, or a builder tap through the runtime door), `quote_abandoned`
(a draft review not saved for 7 days, written by the nightly job once per draft revision).

Gate: the file only runs on `jobguard_v2_local` with `app.v2_deployment` present (2273).
Every writer returns false unless `app.v2_is_pilot()` is true, so rehearsal and CI write nothing.

Safety:
- Tenant RLS plus the RESTRICTIVE `v2_practice_firm` lock; runtime has no table grants and only
  EXECUTE on `app.v2_pilot_record_event(kind, job, session)`, which takes the tenant, firm and
  actor from the bound request, never from the caller.
- A BEFORE INSERT trigger refuses a job from another firm (`V2_PILOT_EVENT_OTHER_FIRM`); a BEFORE
  UPDATE/DELETE/TRUNCATE trigger refuses any change (`V2_PILOT_EVENT_IMMUTABLE`).
- The nightly job sees draft jobs and reviews only through two narrow policies that open while
  `app.v2_pilot_nightly` equals the current transaction id, set and cleared inside
  `app.v2_pilot_mark_abandoned_quotes()`.
- The app write is caught and logged by event and error code only; it never blocks or rolls back
  starting or opening a job.

Recovery / forward fix: nothing reads these rows except the report. To back out, a later
migration drops `app.v2_pilot_record_event`, `app.v2_pilot_event_write`,
`app.v2_pilot_mark_abandoned_quotes`, `app.v2_pilot_record_assist`, `app.v2_pilot_nightly_open`,
`app.v2_pilot_event_job_owned`, the policies `v2_pilot_nightly_job` (app.job) and
`v2_pilot_nightly_review` (app.proposal_review), then the table. The app call already treats a
missing function as a logged no-op. Re-running 2350 is safe (every object is created if missing).
