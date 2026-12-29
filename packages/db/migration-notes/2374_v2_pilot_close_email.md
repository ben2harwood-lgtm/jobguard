# 2374 HO-SEND: pilot builders email the handover link themselves

V2 only (gated on `jobguard_v2_local`, 2106's `v2_practice_firm` policy, 2296's release table and 2273's `app.v2_is_pilot()`).

- `app.v2_pilot_close_email`: the claim for one customer email. One row per handover release (`UNIQUE (tenant_id, kind, subject_id)`), written in the same transaction as the release and before anything is sent, so a retry, double tap or crash cannot email twice. It stores the recipient's sha256, never the address.
- `app.v2_pilot_close_email_outcome`: one row per claim, `sent` with the provider reference or `not_confirmed` with a short code. Never message text.
- Insert guards (definers owned by `jobguard_migration`, so they can read the deployment marker): refused unless `app.v2_is_pilot()`; a `handover_link` claim must name a release on the same job whose recipient hashes to the claim's and is not `.invalid`. `kind = 'aftercare_offer'` is in the CHECK but refused by this guard until 2375.
- Both tables are insert-only (`app.reject_immutable_authorization_record`), job-bound like 2296 (runtime policy on `lp11_policy_tenant()` + job EXISTS, plus the restrictive `v2_practice_firm` lock). Runtime has SELECT and INSERT only.

Rehearsal and practice never write here (the guard refuses outside the pilot database; the app only claims in pilot). Main's databases are untouched.

One email per version, per address: while a version's latest live link has an email that went (or a claim under 10 minutes old with no answer), a new claim for that version is refused, unless the new release's recipient differs (case and spaces ignored). So a corrected customer email gets its own link, and the earlier link shows that a newer pack is available.
