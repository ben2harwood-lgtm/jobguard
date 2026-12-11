# 2265 · V2 audit firm resolver can read its own firm's firm-owned rows (RED: firm, H1 AU-01)

V2 bootstrap applies this after DF-12 (2238). Like the other V2 migrations, it does nothing unless both the dedicated
jobguard_v2_local database and the V2 firm policy exist. Ordinary databases gain no policy.

`app.v2_audit_event_firm` (2106, extended by 2184) decides which practice firm owns an audit event whose subject is a
crew contact, a price book rate or an inbound mail item. It is a SECURITY DEFINER owned by `jobguard_migration`.
`app.v2_crew_contact`, `app.v2_price_book_rate`, `app.v2_inbound_item` and `app.v2_inbound_command` FORCE row level
security, and their policies name only `jobguard_runtime`, so the definer read no row and found no firm. Every event
on those subjects was hidden from its own firm as well as from others (fail closed; found by H1 MM-02).

This adds one SELECT-only policy per table for `jobguard_migration`, bound to the request's own tenant AND firm
(`app.lp11_policy_tenant()` and `app.current_firm_profile_key()`), the pattern 2258 uses for `app.v2_firm_default`.
So a firm's event resolves to that firm for that firm only; another firm's row stays unreadable, resolves to nothing
and stays hidden. The only definers owned by `jobguard_migration` that read these tables are the audit resolvers
(`v2_audit_event_firm`, `v2_row_jobs`); both return a firm key or job ids for the visibility check, never rows. No
write policy or grant is added, and runtime policies are unchanged. Each policy is dropped and created again, so a
re-run leaves exactly one per table.

Proof (seed): the Q98 catalog test now also reads every firm-owned event as its own firm's bound runtime connection
(`runtimeUnresolvedAuditEvents`); with the rate policy dropped it reports the firm's rate events, and on v2/main
without 2265 it reports crew, rate and inbound mail events. C3C, Q92 and K6A check own-firm-visible and
other-firm-reads-none per family.

Recovery: the change is four SELECT policies and nothing else. To back it out, `DROP POLICY v2_audit_firm_resolver`
on the four tables; events go back to hidden from every firm (fail closed), and no data changes either way.

Correction strategy: forward-fix through a separately allocated migration.
