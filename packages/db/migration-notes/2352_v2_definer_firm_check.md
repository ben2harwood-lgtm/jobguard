# 2352 · Two job helpers check the firm, not just the tenant (RED: firm, V2-FL-FX, replaces #981)

A late V2 migration (it runs after the closed bootstrap list, in number order). It does nothing unless both the
dedicated jobguard_v2_local database and the V2 firm policy on app.job exist, so ordinary databases are unchanged.

Practice firms share one backing tenant. FL-F (#978) found two runtime-callable SECURITY DEFINER helpers that check
only the tenant: `app.require_current_job_parties(tenant, job)` and `app.require_watchdog_live(job)`. Called with
another firm's job, they answered as if it were the caller's own. #981 fixed both as bootstrap migration 2057, but it
never landed, and v2/main still carried main's 0749 bodies.

- Both are redefined with main's latest bodies (0749), plus one condition on the job lookup:
  `NOT app.v2_job_hidden(tenant, job)`. That is app.job's own firm rule from 2106 (2001's practice rule plus imported
  jobs), the same one the restrictive `v2_practice_firm` policy applies. Runtime can't call `v2_job_hidden` (2320);
  these definers are owned by `jobguard_migration`, which can.
- Another firm's job reads as missing, with the error each helper already raises for a job that doesn't exist
  (`NOT_FOUND` P0002 and `JOB_NOT_FOUND` 42501), so the answer tells nothing.
- `require_watchdog_live` keeps its delegated customer-message path unchanged; that path is already scoped to the job
  and command.
- Owner, SECURITY DEFINER, `search_path` and grants are unchanged, and the file is safe to run twice (seed test).

Proof (seed, FL-FX checks): all four fail on v2/main without 2352 and pass with it.
