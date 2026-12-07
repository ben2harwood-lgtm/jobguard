# 2200 — V2-D4 crew-brief job-row lock (RED)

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

Lock order: generation keeps quote_draft FOR UPDATE first, then the job FOR
SHARE. Neither cancellation nor closure locks quote_draft, so the order cannot
invert. Customer acceptance (2103) takes job FOR SHARE, which does not conflict.

Expand-only: one function, no table, data or policy change. Rerunning
bootstrap replaces the function in place. Forward fix preferred. To roll back,
drop the function after reverting the repository call; nothing else uses it.

Seed proof: catalog (definer, fixed search_path, grants), idempotent rerun,
second-firm refusal without a lock, and a closure racing generation (waits,
then refuses) with no deadlock.
