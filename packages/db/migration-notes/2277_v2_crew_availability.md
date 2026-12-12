# 2277 · V2-DF-3 crew working days and days off (RED)

V2 bootstrap applies this after the crew records (2027) it references. Like the other V2 migrations, it does nothing
unless both the dedicated jobguard_v2_local database and the V2 firm policy exist. Ordinary fresh or upgraded
databases gain no table, policy or grant; the purchase-order audit suite asserts this. There is no backfill: a crew
record with no availability row has none set, and nothing warns about it.

`app.v2_crew_availability` holds a crew record's working days (ISO weekdays) and days off (dates). Each row is the
whole availability at one moment and is immutable: a change is the next revision of the same crew record, chained by
`previous_revision`. A foreign key binds every row to the first revision of a crew record in the same tenant and firm,
so a firm can only set availability for its own crew. The table has FORCE RLS, a permissive runtime policy keyed by
tenant and bound firm, and the restrictive `v2_practice_firm` lock on its own `firm_key`. The runtime may only SELECT
and INSERT. Audit events use the crew record as their subject (`crew_contact`), carrying ids, revisions and a digest
of the days, never the days themselves.

Availability only warns (the plan's clash check and the crew picker). It never blocks an assignment.

Correction strategy: forward-fix through a separately allocated migration. Never rewrite availability rows.
