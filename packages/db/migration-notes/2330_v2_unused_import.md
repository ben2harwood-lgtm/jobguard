# 2330 — Q-06 unused imported customers (RED personal data)

Local V2 only. Discovered after the closed bootstrap list, including 2303 and 2321.
No new table or runtime mutation grant. Reapplying the migration preserves existing
records. Existing imports use their original server timestamp. The nullable removal
stamp starts empty.

For synthetic rehearsal only, an unused import expires 720 hours after import.
Edits do not restart this clock. This is a practice assumption pending a D07 decision
before real data. Restrictive read policies hide overdue details including from the
job picker. Opening the import manager posts a firm-scoped cleanup and list request.
Physical erasure waits for that request. There is no scheduled worker in this packet.
Backups follow their own schedule.

The editor check and the firm's existing import lock cover the write and replay
lookup. The first event ID is derived from firm and command, and the request digest
detects changed input. Older import IDs lack this digest and cannot recreate a
removed contact. The same row can be deliberately imported with a new ID after
removal. The ledger keeps opaque identities for the firm resolver and replaces the
removed row's matching key with a random digest.

The insert guard requires 2321's owner path even if 2303's grant returns. Revision
and binding inserts check firm and expiry and lock the import against removal.
Only the bound editor definer can erase the exact unused revisions. Updates stay
forbidden. An edit replaces those unbound details with fresh revisions. Any past
customer or payer binding prevents both changes. A separately bound site survives
removal. The foreign keys also protect referenced revisions. No job clock changes.

Proofs in tools/v2/seed.integration.test.mjs cover migration reapplication, the
insert guard, firm separation, expiry, stale and changed commands, audit rollback
and replay. tools/v2/prices.browser.test.mjs shares sign-in for edit and removal.
Forward fix only. Stop the management route if needed and preserve the guards,
removal stamps and audit history. Erased details cannot be reconstructed from them.
