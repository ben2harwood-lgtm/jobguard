# 2358 — Q147 V2-DF-16 firm defaults (RED money)

Local V2 only: the migration is a no-op outside jobguard_v2_local or without the
v2_practice_firm policy on app.job. The bootstrap applies it as a late V2 migration. One new relation,
app.v2_firm_default: immutable revisions of one firm's defaults (markup for a new
price-book material, 0 to 500%; an optional deposit on acceptance, 0.01% to 100%;
optional days-to-pay, 0 to 365), FORCE RLS keyed by the bound firm plus the
restrictive v2_practice_firm lock, migration ownership, runtime SELECT/INSERT only.
No role and no change to any other table. One routine is redefined:
app.v2_audit_event_firm (2106's audit-event firm resolver, as 2303 left it) gains a
'firm_default' arm, so a firm's "defaults recorded" audit event resolves to that firm
through its own defaults rows, even when the firm has no firm_profile row (Codex
round 1 on #1376). Every other arm is 2303's text unchanged (2184's arms plus
imported_party). It is replaced as jobguard_migration, the resolver's owner, as 2303
does, inside the one gated block. A late migration that runs after 2303
(-- v2-after: 2303_v2_imported_party; was 2258, renumbered at the catch-up because
late V2 migrations run in number order); rerunning 2106, 2184 or 2303 alone takes
the arm back out until 2358 runs again.

Defaults only pre-fill forms the builder saves (a new material's markup, a new
payment schedule's deposit). Nothing reads them to change an issued invoice, a saved
rate or a saved schedule. VAT status and number stay in Q133's firm VAT registration.

Builder-only: the route reads and writes it only for the firm's owner
(app.v2_work_plan_editor). Actor ids are the person's real membership.

Expand-only. Restart bootstrap is safe. Forward fix preferred; to roll back,
disable the defaults route and keep the rows. Rerunning 2184 restores the old
resolver; firm_default events are then hidden from every firm, never shown to another.
