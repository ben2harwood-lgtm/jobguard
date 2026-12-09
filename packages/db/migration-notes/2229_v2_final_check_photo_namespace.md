# 2229 — Q74 V2-G6A B2: main's Final Check worker reads a V2 job (RED firm)

Local V2 only: a no-op outside jobguard_v2_local, without the v2_practice_firm policy
on app.job, or when not run by the bootstrap's administrator pass. Bootstrap applies
it after 2222.

Main's Final Check worker reads a job's sources in an observation read, where no lp6
request binding is held and app.current_firm_profile_key() is NULL, so 2106's firm
policy on app.job hid every practice job from it and Final Check never completed on V2.

Adds the pinned definer app.v2_observation_job(t, j, d): true only when this
transaction, read by this session's own user, holds main's observation scope for
exactly job j of the practice tenant, d is that job's practice digest and a live
linked namespace, and no lp6 request binding is present. Only the practice arm of
app.job's v2_practice_firm USING clause widens with it; WITH CHECK is unchanged, so
nothing can be written under a scope. The firm-lock guard accepts exactly this text.

No table or role change; the runtime gets EXECUTE on the new function only. Forward
fix preferred; rollback is re-creating 2106's app.job policy.

Renumbered 9 Dec 2026: was 2203; B1 landed as 2222/2223 (was 2201/2207), so this re-cut takes 2229 from the register and runs after 2222. The SQL bytes are unchanged; its comment still names the old numbers.
