# 2326 · V2 price-book audit salt (H1 PB-06, RED audit)

Pre-pilot hardening item PB-06, from the Q92 plan check (P2 3) and the Q92
follow-ups file, item 1. V2-gated like 2095: it does nothing outside the
`jobguard_v2_local` database or before app.job's `v2_practice_firm` policy
exists, so the shared runner skips it on a fresh install and the V2 bootstrap
runs it as a late migration, after its closed list. It refuses to run if
2095's `app.v2_price_book_rate` is missing.

Q92's `v2.price_book.rate_recorded` audit event kept a plain SHA-256 of the
rate content (kind, name, trade, unit, pence, markup, retired). That content has
a small value space, so anyone holding the audit log could confirm a guessed
price against the digest (AGENTS.md §5.7: hashes can still be personal data).

2326 adds `audit_salt text NOT NULL` to `app.v2_price_book_rate`, a 64-hex value
from two random uuids (no extension), checked by
`v2_price_book_rate_audit_salt_hex`. The volatile default gives every existing
row its own salt when the column is added. Runtime keeps SELECT and INSERT only,
so a stored salt never changes.

The repository (`packages/db/src/v2-price-book-repository.ts`) reads the new
row's salt back and writes `hashes.rateKeyed = HMAC-SHA256(audit_salt, same
JSON)` instead of `hashes.rate`. The salt stays in the firm-locked rate row and
is never returned to callers or put in the payload. Whoever holds the rate row
can recompute the digest; the audit log alone can't confirm a price.

Events written before 2326 keep their unsalted `hashes.rate` (the chain is
append-only). Only practice rehearsal data exists today, and Q92 said this must
land before any non-practice firm stores real rates.

Rollback: forward-fix is preferred. A rollback is a code change and a database
change together: revert the repository to the plain digest, then
`ALTER TABLE app.v2_price_book_rate DROP COLUMN audit_salt`. Events written with
`rateKeyed` stay in the chain; without the column they can no longer be
recomputed.

Tests (`tools/v2/seed.integration.test.mjs`): the record and import audit-chain
tests check each event's `rateKeyed` against the row's own salt, that the payload
holds neither the salt nor the unsalted digest, that each revision has its own
salt, and that the salt is never returned. The upgrade test drops the column
over the populated price book, installs 2326 (every row gets its own valid salt,
no other value changes, same column, default, check and grants), then reruns it
twice with no salt changed.
