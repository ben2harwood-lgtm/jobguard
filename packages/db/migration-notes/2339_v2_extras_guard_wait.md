# 2339 · Extras guard waits out a short hold on the job (H1 EX-03)

Pre-pilot hardening item EX-03. 2116's Extras guard (`app.v2_guard_extras()`, a
BEFORE INSERT trigger on `app.variation_revision`, `app.variation_approval` and
`app.variation_rejection`) takes the job row `FOR KEY SHARE NOWAIT`, so Close and the
final-account lock (both `FOR UPDATE` on the job) are never waited on. That also made
any other command that held the job `FOR UPDATE` for a moment turn a customer's or
builder's extra decision into a "busy" refusal.

2339 re-installs `app.v2_guard_extras()` with 2116's checks unchanged and in the same
order. The only change: the `NOWAIT` is retried up to 20 times, 50 ms apart (about a
second), before `VARIATION_JOB_BUSY` (SQLSTATE 40001). It still never waits on the
lock itself, so the deadlock 2116 avoids (final-account lock takes the job, then waits
on this command's extra) stays avoided; that case now answers after about a second.

The customer portal (apps/api `customer-variation.ts`) now answers `JOB_WORK_CLOSED`
(P0001) and `VARIATION_JOB_BUSY` (40001) from this guard with a 409 and plain words,
instead of the generic 503.

Applied only in the V2 database; a no-op elsewhere. Safe to run twice (CREATE OR
REPLACE; owner `jobguard_migration`, SECURITY DEFINER, pinned search_path, no runtime
EXECUTE, triggers untouched).

Rollback: forward-fix is preferred. To undo, re-run 2116 (it re-installs the
NOWAIT-once function and its triggers; a re-run is a no-op otherwise).

Tests (`tools/v2/seed.integration.test.mjs`): "H1 EX-03" holds the job `FOR UPDATE`
for 300 ms and the approval goes through after it, charged once; the existing
EXTRAS-GUARD busy test still gets a retryable conflict while the hold lasts. Upgrade:
"EXTRAS-GUARD: 2116 runs twice" re-runs 2116 (the old guard is back), then 2339
twice: the wait is installed and the triggers are unchanged.
