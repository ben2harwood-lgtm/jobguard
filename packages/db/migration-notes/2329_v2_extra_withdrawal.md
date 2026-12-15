# VR-01 · Extra withdrawals and approval ordering · RED

2329 runs only in `jobguard_v2_local`. The V2 bootstrap discovers it after the
closed list. Reapplying replaces the same function and two triggers. No table,
row, role grant or RLS policy changes. The shared runner has no schema changes
outside V2, hence the empty migration proof.

The revision and approval triggers run after 0694 locks the variation. They
read under the caller's existing permissions. A recorded withdrawal blocks
either insert. A rejected extra can be repriced only for a recorded customer
decline of the current revision, subject to the existing 2116 choice guard.
A rejected draft without that fact stays rejected.

When E9 is installed, its choice writer records the withdrawal intent before
calling reject. Both inserts try E9's transaction lock for the proposal's
tenant, job and choice. E9 can itself be waiting for the variation, so a busy
lock returns the existing retryable conflict. A fresh read under that lock
refuses any withdrawal intent, even while the extra still looks priced.
Approval that wins first holds the lock until commit. E9 can then see the
approval. Rejection can still complete the withdrawal.

The existing commands retain their replay checks and same-transaction audit.
The VR-01 and EXTRAS-GUARD cases in `tools/v2/seed.integration.test.mjs` cover
both lock orders using a choice-table fixture, explicit withdrawal, ordinary
decline, closed and locked jobs, replay and rollback. E9 is absent on this base.

Forward fix by replacing the guard in a later V2 migration. Pause Extras writes
if the guard needs to be removed. Removing it alone would reopen the race.
