# DK-01 · RED · V2 proposal expiry

2331 runs only on the local V2 database after the firm lock, 2247 and 2313. Other databases return
without changes. No bootstrap edit is needed. Reapplying the migration does not erase data.

The checked saved-words receipt now clears the linked proposal JSON, proposed line data, source
references and dismissal text. The empty object is a tombstone. Foreign keys from reviews and open
facts still resolve, and source hashes and scope identities survive. The immutable proposal trigger
allows only this one-way owner update for the named tenant, job and source. Capture reads return
unavailable after deletion. The human command keeps its existing single audit append and replay.

The daily worker discovers end events and rechecks the event, contract form and London date under
the keeping and work locks. It takes the source claim lock before checking for other jobs. It uses
2238/2247/2313 for new erasures, and clears leftover proposals for previously erased sources.
It never reuses a human actor. A null erasure membership denotes the system, and a restrictive
insert policy still requires a membership for runtime. The event names the system and work event.
The worker calls the database append function inside the per-job transaction. A failed append rolls
back the job. Receipt uniqueness and the empty proposal prevent a second effect on retry.

The unlogged control-plane table holds only the current transaction's temporary authority. Its
forced RLS limits access to the migration owner for that transaction on the V2 actions login.
The worker receives only discovery and sweep execution. V2 policies allow the definer to check
tenant-wide claims for sharing and limit writes to the job and source. The audit writer gets the
head and specific event for that transaction. No browser or queue login receives these privileges.

The DK-01 and DF-12 cases in tools/v2/seed.integration.test.mjs cover manual erase, stale discovery,
deeds, other firms, rollback, concurrent replay, upgrade and rerun. Run the full V2 seed on PostgreSQL.
For a fault, stop the V2 worker and forward-fix the gated migration before restarting. Rehearsal
volumes can be recreated. Reverting code cannot recover deleted personal data.
