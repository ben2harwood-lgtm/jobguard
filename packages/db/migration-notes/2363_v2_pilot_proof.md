# 2363 PILOT-PROOF: a pilot builder's own proof file

V2 only (gated on `jobguard_v2_local` and 2106's `v2_practice_firm` policy), like 2136.

- `app.synthetic_evidence_original.environment` may also be `pilot_no_charge`. A BEFORE INSERT trigger makes the label follow the deployment (`app.v2_is_pilot()`), so a rehearsal row can't claim to be real and a pilot row can't be labelled synthetic. The 0734 stage-completion and final-lock guards still require the exact bytes in this table; no proof check changes.
- `app.v2_proof_upload_declaration`: what the builder said each of their own uploads is (`electrical_certificate` or `completion_photo`). Insert only, pilot only, one per pending proof upload; tenant + firm (`v2_practice_firm`) policies.
- `app.v2_proof_statement_answer` + `app.v2_answer_job_proof_statement(credential_digest, job, command)`: the V2 answer to "does this job include electrical work?" for a linked pilot builder (main's writer runs only on the demo database). 2136's reader gives the authority and canChange. "No" to "yes" stays possible until the final account is locked; "yes" to "no" only while canChange. The linked builder's own membership and the time are kept.

Rehearsal and practice: unchanged (the writer and the declaration refuse outside pilot).
