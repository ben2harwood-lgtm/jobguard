# 2256 — Q129 V2-DF-4 crew cost day-rate (RED money)

Renumbered 2204 -> 2236 on 11 Dec 2026 (V2 register; base highest was 2230), then 2236 -> 2256 the same day (base highest 2238 after DF-12). The SQL is unchanged.

Local V2 only: the migration is a no-op outside jobguard_v2_local or without the
v2_practice_firm policy on app.job. Bootstrap applies it after 2203's slot (after
2184). One new relation, app.v2_crew_cost_rate: immutable revisions of one crew
record's day-rate in whole pence (ex-VAT, 0 to £100,000), bound by foreign key to
the firm's own crew record (2027), FORCE RLS keyed by the bound firm plus the
restrictive v2_practice_firm lock, migration ownership, runtime SELECT/INSERT only.
No routine, no role, no change to 2027's crew contact or 2202's availability.

Builder-only: the rate route and job profit read it only for the firm's owner
(app.v2_work_plan_editor); crew and customers have no route to it. Actor ids are
the person's real membership, as 2176 and 2027.

Expand-only. Restart bootstrap is safe. Forward fix preferred; to roll back,
disable the rate route and the profit line and keep the rows.
