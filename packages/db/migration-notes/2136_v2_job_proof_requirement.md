# 2136 · V2 linked builder's proof requirement (Q81 V2-AUTH-1)

The checked V2 bootstrap applies 2136 after 2068. The shared runner leaves databases
without the dedicated V2 database name and firm policy untouched.

Main's `app.job_proof_requirement` (0734) asks `app.lp6_session_authority` for a home
practice-session digest. A linked V2 session has a namespace digest, so lp6 refuses it by
design, and a linked builder couldn't read a job's proof (H1 blocker B3). 0734, lp6, main's
proof functions and their grants are unchanged.

2136 adds `app.v2_job_proof_requirement(credential_digest, job, revision)`, a read-only
security-definer function owned by `jobguard_migration` (as 0734's reader is), with a
`pg_catalog, pg_temp` search path. Only `jobguard_runtime` may execute it. It is a mirror of
0734's `job_proof_requirement` and the `read_job_proof_statement` it calls. Only the authority
differs:

- the credential must resolve through `app.v2_work_plan_editor`, which goes through
  `app.linked_practice_authority` (live credential, namespace session and parent sign-in, bound firm);
- the bound tenant must be the transaction's tenant;
- the job must belong to the bound firm, through the same owned-job walk 0734 uses.

A refused caller gets 42501 with `FORBIDDEN` or `NOT_FOUND`, as from 0734. The seed parity test
checks that it returns exactly what 0734 returns for a home session on the same fixture, in
every state.

2136 also adds the restrictive `v2_practice_firm` policy to `app.stage_completion` and
`app.stage_review_event` (through both its stage completion and its evidence invalidation). The site-complete write lands there,
and both carried tenant isolation only, so a second firm sharing the practice tenant could
read or write them for this firm's job.

For a forward fix, add a subsequent V2 migration. Dropping the function and the two policies
returns the state before 2136.

Renumbered 2089 -> 2112 on 1 Dec, when AUTH-1 landed alone above v2/main's 2106 (V2 migration register).
Renumbered 2112 -> 2114 on 2 Dec (above v2/main's 2113), then 2114 -> 2122 on 4 Dec, above v2/main's 2117 and the seed speed-up (2118) and K5 (2119-2121) that land first. SQL unchanged.
Renumbered 2122 -> 2136 on 6 Dec, above v2/main's 2125 (E1 open facts) and the register's claims (V2 migration register). SQL unchanged.
