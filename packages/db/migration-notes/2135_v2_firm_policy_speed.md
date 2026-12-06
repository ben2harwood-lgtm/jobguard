# 2135 · V2 firm policy speed

The checked V2 bootstrap applies this migration straight after 2106. The shared runner leaves any database that is
not the V2 local database, or lacks 2106's policy and function, untouched.

It changes no table, grant, row or answer. It redefines two things 2106 made:

- `app.v2_firm_owns_imported_job(t, j)` gives the same answer from the other end. 2106 walked forward from every job
  the bound firm owns, through every import, and then asked whether `j` was among them. 2135 walks back from `j`: an
  imported job with no practice session of its own steps to the job it was imported from, using the same links as
  2106 (a v3 import row, or, when there is none, v1's frozen parties and its succeeded adopt receipt). It stops at a
  job that names a practice session, and `j` is the firm's when that session is the firm's. Each imported job has
  one source, so the walk is a short chain rather than the firm's whole job list.
- `app.job`'s `v2_practice_firm` policy is recreated to call the new walk. Its firm key stays a live
  `app.current_firm_profile_key()` call per row, exactly as in 2106: that function also checks that the bound session
  is still valid, so a read that outlives a revoked or expired session returns no more rows. (An earlier draft read the
  key once per statement; desktop review found that let a held cursor keep reading after the session ended, so it was
  dropped, with a PostgreSQL regression.)

Why: a profiled seed run on v2/main (bfa5c2eb) spent about 220 s in the forward walk (130k calls) and about 194 s in
the firm key (595k calls), mostly through app.job's policies inside other policy helpers. The K4 chasing rehearsal
had reached about 192 s against its 240 s limit.

Rerunning is safe: both statements replace what is there.

Recovery: if a firm's job visibility is ever wrong after 2135, do not hand-restore 2106's definitions, because the next
bootstrap reapplies 2135. Ship a corrective V2 migration numbered after 2135 that restores 2106's
`app.v2_firm_owns_imported_job` body and `v2_practice_firm` policy (or the corrected rule), add it to
`tools/v2/bootstrap.mjs` straight after 2135, and update `tools/v2/firm-lock/guard.mjs` and the Q89/Q96 seed cases to
pin the corrected rule.

Renumbered from 2115 to 2118 on 4 Dec 2026, then to 2135 on 6 Dec 2026 to sit above v2/main (2124, 2125) and the register's claims; SQL unchanged.
