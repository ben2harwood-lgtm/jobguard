# Q154B CLOSED-JOB-ANSWER · Final Check answers refuse a closed job · RED

2272 runs only in jobguard_v2_local, in the V2 bootstrap's administrator pass (as 2103, 2145 and 2270 do); the shared
runner and every main database treat it as a no-op. It redefines two routines, each with its earlier body and one
added line, `PERFORM app.ch4_require_open(t,j);`, straight after the stored-replay return:
- app.record_final_check_disposition: 2270's V2 body (main's 0749 body with the receipt keyed by job and item).
- app.confirm_final_check_catch: main's 0749 body.

Before this, an owner could close a job after its Final Check completed and still answer a revealed item or confirm it
as extra work. job-work-state-v1 says a new use of a completed check needs the job open, under the job lock. Both
routines already lock the job row FOR UPDATE (final_check_builder(.., true)) before the replay check, so the open check
runs under that lock. A true replay of an earlier answer or catch still returns its saved result. A new one on a closed
job raises JOB_WORK_CLOSED and writes nothing.

Unchanged: signatures, SECURITY DEFINER, search_path, owner and grants (CREATE OR REPLACE keeps them); authority, lock
and replay order; every write. No table, data or grant changes.

Proof (tools/v2/seed.integration.test.mjs, "Q154B"): body parity for both routines (one line added), owner/security/
config/grants, safe to run twice; on the authenticated close-out route, an answer and a catch while open (each
replayed), then close: both replay with their saved results, a new answer and a new catch get 400 JOB_WORK_CLOSED on
the route and the command, and nothing is written.

Recovery: rerun 2270's record_final_check_disposition statement and 0749's confirm_final_check_catch statement as the
V2 administrator (forward fix preferred). Main is unaffected. Reopening is refused on V2 today (capacity admission), so
a closed V2 job's open items stay unanswered until reopening exists.
