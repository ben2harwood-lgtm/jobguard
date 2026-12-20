# 2251 — V2-D4 crew-brief job-row lock (RED)

Local V2 only: the migration is a no-op outside jobguard_v2_local or without
2001's v2_practice_firm policy on app.job. Bootstrap applies it after 2184.

Why: crew-brief generation reads the accepted plan, then writes the brief. A
cancelled acceptance (app.record_quote_disposition) or a job closure (the
job_work_state_event trigger) both take the app.job row FOR UPDATE. Without a
lock on the job row the brief could read the plan before a cancellation
commits and then commit a current brief for a cancelled job. Generation now
holds the job row FOR SHARE for its transaction, so a cancel or close either
waits for the brief or commits first and is then seen.

Runtime has no UPDATE grant on app.job and cannot take FOR SHARE itself. One
new owner-only SECURITY DEFINER routine, app.v2_job_share_lock(tenant, job),
with search_path fixed to pg_catalog, pg_temp. EXECUTE is revoked from PUBLIC
and granted to jobguard_runtime only (not worker or shadow). It refuses
(42501 JOB_LOCK_REFUSED) unless the tenant is the bound tenant, the session is
bound to a practice firm, and the job passes app.job's v2_practice_firm rule
(2135) for that firm. The firm check is an unlocked read, so another firm's job
is never locked, not even briefly. The repository maps the refusal to the same
NOT_FOUND it gives for an invisible job.

Lock order: generation takes the job FOR SHARE first, then quote_draft FOR
UPDATE. The customer's quote page (identity.customer_portal_quote, 2103 and
main 0545) takes the job FOR UPDATE and then quote_draft FOR SHARE, so the
draft-first order would deadlock with it. Cancellation and closure never lock
quote_draft. Quote saves lock quote_draft and then take only KEY SHARE on the
job through their foreign keys, which FOR SHARE does not block, and no path
locks quote_draft and then updates the job row.

Expand-only: one function, no table, data or policy change. Rerunning
bootstrap replaces the function in place. Forward fix preferred. To roll back,
drop the function after reverting the repository call; nothing else uses it.

Seed proof: catalog (definer, fixed search_path, grants), idempotent rerun,
second-firm refusal without a lock, and a closure racing generation (waits,
then refuses) with no deadlock, and the customer's quote-page lock order
(job, then draft) running against generation without a deadlock.

Renumbered 2200 -> 2219 -> 2227 -> 2233 -> 2251 at catch-ups on 9 and 11 Dec 2026 (v2/main took 2212, 2220, 2229, then 2238; register next free).
