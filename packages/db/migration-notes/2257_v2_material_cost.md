# 2257 — Q130 V2-DF-5 materials from the accepted quote (RED money)

Renumbered 2205 -> 2237 on 11 Dec 2026 (V2 register; base highest was 2230), then 2237 -> 2257 the same day (base highest 2238 after DF-12). The SQL is unchanged.

Local V2 only: the migration is a no-op outside jobguard_v2_local or without the
v2_practice_firm policy on app.job. Bootstrap applies it after 2184. Two new
relations:

- app.v2_material_seed: one row per accepted quote revision of a job, the command
  that seeded it and the accepted lines whose cost couldn't be told (with why).
- app.v2_material_cost: one immutable row per costed accepted line, naming the
  firm's own price-book rate revision by foreign key, its cost and sell price per
  unit, the quoted quantity and unit, the line cost in whole pence, and the
  materials-list line the seed started (null when the item was already listed).

Both: FORCE RLS keyed by tenant and bound firm, plus the restrictive
v2_practice_firm job lock (2106's job-bound shape); migration ownership; runtime
SELECT/INSERT only. No routine, no role, no change to 2079's material lines, which
never carry a cost, so a merchant enquiry never shows one.

Builder-only: the route resolves the firm's owner (app.v2_work_plan_editor)
before any read or write. Actor ids are the person's real membership.

Expand-only. Restart bootstrap is safe. Forward fix preferred; to roll back,
disable the costs route and keep the rows.
