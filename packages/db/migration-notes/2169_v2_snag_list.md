# 2169 · V2 snag list

Main's QW-4 snag list (0782, as of fba098467) on JobGuard Ultimate, without
SYNC-1. The checked V2 bootstrap applies it after the V2 firm lock on `app.job`
(2106, 2135) and the watchdog command lock (2137). The shared runner leaves any
database without the V2 database name, the job's firm policy and
`app.v2_firm_owns_imported_job` untouched, so main's databases see no change.

Tables, columns, routines, the audit payload and grants are 0782's. Three
changes:

1. `app.snag_practice_actor` checks V2's own job state instead of main's
   practice binding. Main's version calls `app.final_check_bound_practice` and
   `app.final_check_practice_owns_job` and refuses every database but
   `jobguard_synthetic_demo`. The V2 version requires the bound actor and
   tenant, the shared practice tenant, the bound firm key
   (`app.current_firm_profile_key()`), and a job that firm owns by app.job's
   2106 rule: its own job, or an imported job it owns. Snags can be recorded
   while the job is live (`app.require_watchdog_live`, unchanged). Nothing here
   binds the close-out (final check); that stays open for G6.
2. Every table carries the restrictive `v2_practice_firm` lock through a
   visible job, like 2126.
3. Re-runnable: tables are `IF NOT EXISTS`, routines `CREATE OR REPLACE`, and
   policies and triggers are dropped before they are made. If main's 0782 later
   reaches this database it runs first, and 2169 then only swaps the actor
   check and adds the firm lock.

Row security is forced. The runtime reads only; every write is one of 0782's
checked SECURITY DEFINER routines, and rows are append-only.

For a forward fix, add a subsequent V2 migration and keep the rows. To rehearse
the preceding branch, keep the existing V2 state for reference and use fresh
state in a separate checkout.
