# 2397 · V2 Your suppliers list (Q146 / DF-15)

RED (firm lock). 2397 is a late V2 migration (tools/v2/migration-order.mjs): the
checked V2 bootstrap discovers it and runs it after its closed list, in number
order, on every start. The shared runner leaves databases without the dedicated
V2 database name and firm policy untouched.

It adds `app.v2_supplier`, the practice firm's own saved merchants: a name, an
optional branch, an optional order email (a reserved `.invalid` address, as
practice data), an optional account number, and up to 12 trades. Each row
carries the firm key, and forced row security limits the runtime to its own
tenant **and** firm, because V2 practice firms share one backing tenant. The
runtime can read and insert only. Rows are immutable: a correction, or taking a
supplier off the list, is the next revision of the same supplier, and a foreign
key keeps every revision in the first revision's firm. A first revision can
never be a removal.

`app.v2_supplier_trades_valid(text[])` is an immutable check helper (each trade
trimmed, 1 to 60 characters, no repeats ignoring case, at most 12).

main's `app.merchant` (0031) is not reused. It is the material-rate catalogue,
keyed by name, written by main's material-rate command and isolated by the
practice material digest rather than the firm key, and it has nowhere to keep a
branch, an order email, an account number or trades. Linking a saved supplier
to a merchant row is left to the screens that need it (the materials enquiry
picker, forwarded-bill routing and merchant open facts).

2397 also replaces the shared security-definer function
`app.v2_audit_event_firm(uuid, text, text)`. It preserves the cases from 2303
and 2358 (firm_default) and adds the supplier lookup so the owning firm can see jobless supplier audit
events. The new `v2_audit_firm_resolver` SELECT policy lets the table owner
(`jobguard_migration`) read only the bound tenant and firm under forced RLS.

Bootstrap runs 2303, then late migrations in number order: 2358, then 2397
(`-- v2-after: 2358_v2_firm_default`; it was 2241 until 2358 landed on v2/main
with its own copy of the resolver). Restoring 2303 alone would
hide supplier events, as would removing the owner policy. Keep the policy
and all resolver cases together in any repair, including cases introduced
later. Verify own-firm visibility and other-firm isolation after recovery.

For a forward fix, add a subsequent V2 migration and keep the supplier rows. To
rehearse the preceding branch, keep the existing V2 state for reference and use
fresh state in a separate checkout.

Seed proof: "DF-15 (2397): …" tests in `tools/v2/seed.integration.test.mjs`
(two-firm isolation in the shared practice tenant and the second firm's real
tenant, catalog and grants, practice-data checks, revisions and removal, and a
re-run of 2397 on a populated database that changes no row, policy or grant).
