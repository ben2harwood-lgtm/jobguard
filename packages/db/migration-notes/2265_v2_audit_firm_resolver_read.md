# 2265 · V2 audit firm resolver can read its own tenant's firm-owned rows (RED: firm)

V2 bootstrap applies this after DF-12 (2238). Like the other V2 migrations, it does nothing unless both the dedicated
jobguard_v2_local database and the V2 firm policy exist. Ordinary databases gain no policy.

`app.v2_audit_event_firm` (2106, extended by 2184) decides which practice firm owns an audit event whose subject is a
crew contact, a price book rate or an inbound mail item. It is a SECURITY DEFINER owned by `jobguard_migration`.
`app.v2_crew_contact`, `app.v2_price_book_rate`, `app.v2_inbound_item` and `app.v2_inbound_command` FORCE row level
security, and their policies name only `jobguard_runtime`, so the definer read no row and found no firm. Every event
on those subjects was hidden from its own firm as well as from others (fail closed; found by H1 MM-02).

This adds one SELECT-only policy per table for `jobguard_migration`, bound to the request's own tenant
(`app.tenant_id`), as 0757 does for `app.firm_profile`. The only definers owned by `jobguard_migration` that read
these tables are the audit resolvers (`v2_audit_event_firm`, `v2_row_jobs`); both return a firm key or job ids for
the visibility check, never rows. No write policy or grant is added, and runtime policies are unchanged.

Correction strategy: forward-fix through a separately allocated migration.
