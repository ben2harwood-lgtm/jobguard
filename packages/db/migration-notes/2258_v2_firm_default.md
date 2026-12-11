# 2258 — Q147 V2-DF-16 firm defaults (RED money)

Local V2 only: the migration is a no-op outside jobguard_v2_local or without the
v2_practice_firm policy on app.job. Bootstrap applies it last. One new relation,
app.v2_firm_default: immutable revisions of one firm's defaults (markup for a new
price-book material, 0 to 500%; an optional deposit on acceptance, 0.01% to 100%;
optional days-to-pay, 0 to 365), FORCE RLS keyed by the bound firm plus the
restrictive v2_practice_firm lock, migration ownership, runtime SELECT/INSERT only.
No routine, no role, no change to any other table.

Defaults only pre-fill forms the builder saves (a new material's markup, a new
payment schedule's deposit). Nothing reads them to change an issued invoice, a saved
rate or a saved schedule. VAT status and number stay in Q133's firm VAT registration.

Builder-only: the route reads and writes it only for the firm's owner
(app.v2_work_plan_editor). Actor ids are the person's real membership.

Expand-only. Restart bootstrap is safe. Forward fix preferred; to roll back,
disable the defaults route and keep the rows.
