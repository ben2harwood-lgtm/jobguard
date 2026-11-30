# 2101 · V2 linked builder answers the job proof statement (Q91 V2-PROOF-STMT)

The checked V2 bootstrap applies 2101 straight after 2089. The shared runner leaves databases
without the dedicated V2 database name and firm policy untouched.

Main's `app.answer_job_proof_statement` (0734) runs only on the demo database (it checks
`current_database()`) and asks `app.job_proof_authority` for a home practice-session digest, which a
linked V2 session never has. So on V2 nobody could answer "Does this job include electrical work?",
every job kept the default requirement (an electrical certificate), and the handover (G2, which
leaves certificates out on purpose, F6) showed no photo. 0734, its grants and the F6 rule are unchanged.

2101 adds `app.v2_answer_job_proof_statement(credential_digest, job, command)`, a security-definer
function owned by `jobguard_migration` (as 0734's writer is), with a `pg_catalog, pg_temp` search path.
Only `jobguard_runtime` may execute it. From the command check to the answer, its body is 0734's line
for line, except:

- the authority is 2089's V2 path: the credential must resolve through `app.v2_work_plan_editor`
  (live linked credential, bound firm), the bound tenant must be the transaction's, and the job must
  belong to the bound firm through 0734's owned-job walk. Then 0734's locks (job share lock, job-proof
  advisory lock, member share lock) and its re-check after the waits;
- 0734's demo-database check is left out, because this function exists only on the V2 database;
- `canChange` comes from 2089's `app.v2_job_proof_requirement`, which returns exactly what 0734's
  reader does;
- a fresh answer also appends a `v2.proof.statement_recorded` event (lower-trust chain) naming the
  builder's real membership, as every V2 proof write does. 0734's checked event, the statement row and
  the receipt keep the practice member, as 0734 writes them.

The firm lock is in the function: `jobguard_runtime` has no privilege on `app.job_proof_statement`
at all, so the only way in is through a definer, and this one refuses a job the bound firm doesn't
own. The seed parity test "Q91 parity" compares the two bodies with exactly these differences.

For a forward fix, add a subsequent V2 migration. Dropping the function returns the state before 2101.
