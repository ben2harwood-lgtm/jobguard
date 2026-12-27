# 2390 · Is this the firm's own job, without listing every job

Two database rules ask whether a job is the signed-in firm's own before they answer for it:

- `app.job_proof_authority` (0734, last set by 2222), behind the final account's proof answer;
- `app.final_check_read_authority` (0732), behind Final Check.

Both listed every job the firm has, and every job brought in from those, and then looked for the one job in that list. In the
shared practice tenant the list is made by walking past every firm's jobs: about 80 ms with 20,000 of them. Today, To check
and Money ask both rules, twice each, for every finished job.

Each rule now looks at the one job first. The firm's own jobs are the first step of the walk, so a job found by the first
look was always in the list. When it isn't found, the walk runs exactly as before, which is how a job brought in part-way
is still found. The same jobs are let in and the same ones refused. Every other line, and each rule's owner, grants and
settings, stay as they are; the migration stops if either body isn't the one it was written for.

Applied only in the V2 database, by its administrator; a no-op elsewhere. Safe to run twice. Running 2222 again takes the
look back out of `app.job_proof_authority`, so 2390 runs after it, as the bootstrap does.

Rollback: run 2222 again (then the later close-out migrations, as the bootstrap does), and put 0732's
`app.final_check_read_authority` back. No data changes.

Tests (`tools/v2/seed.integration.test.mjs`): "Job owner" asks both rules about a finished job, an own job, an imported one, one
nobody owns and one that doesn't exist, for two firms, with the old bodies and the new, and compares every answer and refusal.
"Q74 parity" holds the whole body to 2222's plus this one look.
