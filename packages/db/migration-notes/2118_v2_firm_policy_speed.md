# 2118 · V2 firm policy speed

The checked V2 bootstrap applies this migration straight after 2106. The shared runner leaves any database that is
not the V2 local database, or lacks 2106's policy and function, untouched.

It changes no table, grant, row or answer. It redefines two things 2106 made:

- `app.v2_firm_owns_imported_job(t, j)` gives the same answer from the other end. 2106 walked forward from every job
  the bound firm owns, through every import, and then asked whether `j` was among them. 2118 walks back from `j`: an
  imported job with no practice session of its own steps to the job it was imported from, using the same links as
  2106 (a v3 import row, or, when there is none, v1's frozen parties and its succeeded adopt receipt). It stops at a
  job that names a practice session, and `j` is the firm's when that session is the firm's. Each imported job has
  one source, so the walk is a short chain rather than the firm's whole job list.
- `app.job`'s `v2_practice_firm` policy reads `app.current_firm_profile_key()` once per statement, as an uncorrelated
  subquery, instead of once per job row. As before, it is read only when a row with a practice session needs it.

Why: a profiled seed run on v2/main (bfa5c2eb) spent about 220 s in the forward walk (130k calls) and about 194 s in
the firm key (595k calls), mostly through app.job's policies inside other policy helpers. The K4 chasing rehearsal
had reached about 192 s against its 240 s limit.

Rerunning is safe: both statements replace what is there.

Renumbered from 2115 to 2118 on 4 Dec 2026 to sit above v2/main (2116, 2117); SQL unchanged.
