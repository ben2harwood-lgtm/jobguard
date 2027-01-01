# 2363 PILOT-PROOF: a pilot builder's own proof file

V2 only (gated on `jobguard_v2_local` and 2106's `v2_practice_firm` policy), like 2136.

- `app.synthetic_evidence_original.environment` may also be `pilot_no_charge`. A BEFORE INSERT trigger makes the label follow the deployment (`app.v2_is_pilot()`), so a rehearsal row can't claim to be real and a pilot row can't be labelled synthetic. The 0734 stage-completion and final-lock guards still require the exact bytes in this table; no proof check changes.
- `app.v2_proof_upload_declaration`: what the builder said each of their own uploads is (`electrical_certificate` or `completion_photo`). Insert only, pilot only, one per pending proof upload; tenant + firm (`v2_practice_firm`) policies.
- `app.v2_proof_statement_answer` + `app.v2_answer_job_proof_statement(credential_digest, job, command)`: the V2 answer to "does this job include electrical work?" for a linked pilot builder (main's writer runs only on the demo database). 2136's reader gives the authority and canChange. "No" to "yes" stays possible until the final account is locked; "yes" to "no" only while canChange. The linked builder's own membership and the time are kept. The requirement is read again after the job-proof lock every proof writer takes, so an upload or completion that committed while the answer waited counts (outside review 26 Dec, A7.3).

Rehearsal and practice: unchanged (the writer and the declaration refuse outside pilot).

Outside review (22 Dec): the module guard returns on the database name first and looks up `app.job` with `to_regclass`, so a
database without it never reaches the policy lookup. Step 4 adds `app.v2_final_check_not_read(t, j, run)`: for one saved
run, how many of its frozen sources are a proof file the builder added. Final Check reads it to never say "found nothing"
when it couldn't read a source; the job must be the session firm's own and the run must have its saved binding, else NULL (unknown, never zero; in pilot Final Check then never says "found nothing"). A read-only policy lets the reader
(owned by `jobguard_migration`, held by FORCE row security) see the session tenant's declarations.
