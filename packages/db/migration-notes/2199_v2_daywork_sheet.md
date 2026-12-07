# 2199 — V2-F7 daywork sheets (RED money)

Local V2 only: the migration refuses to run outside jobguard_v2_local, and each
trigger function returns at once there. The bootstrap applies it after 2184.

Two append-only tables, `app.v2_daywork_sheet` and `app.v2_daywork_sheet_version`,
owned by jobguard_migration, FORCE RLS, permissive `v2_firm` (tenant + practice
firm_key) and restrictive `v2_practice_firm` job join (FL-F7). Runtime gets
SELECT and INSERT only; UPDATE and DELETE are refused by grant and by trigger.

Each saved version is the next priced revision of the sheet's own extra, written
through main's variation path (insertVariationProposal, insertPricedVariation):
one "daywork sheet" at exactly the sheet total, with the sheet version's sha256
as the revision's content hash. The customer approves that exact revision through
Q99's customer-authenticated extra approval, so approving the revision approves
that sheet version to the penny.

Triggers (invoker, fixed search_path, EXECUTE revoked from PUBLIC and runtime):
- `v2_daywork_version_check` refuses a version that isn't the next one, changes
  the date or firm, isn't its extra's current priced revision of the same number,
  differs from it by a penny or by hash, has line sums that don't add up, or
  follows an approval or rejection.
- `v2_daywork_extra_revision` (deferred to commit) refuses any revision of a
  sheet's extra that isn't a sheet version, so main's revise can't re-price it.
- `v2_daywork_extra_approval` refuses any approval of a sheet's extra that isn't
  customer_authenticated, so a builder can't approve their own sheet.

Customer read: `identity.v2_customer_daywork` (owner jobguard_migration, definer,
fixed search_path, EXECUTE for jobguard_identity only, refused outside V2) makes
main's customer_variation session calls, then returns every line of the sheet
version whose hash and revision are the extra's current ones. A SELECT-only
`v2_customer_read` policy for jobguard_migration is bound to
`app.lp11_customer_tenant('variation_job', job_id)`, so it opens only that one
customer's job inside their checked scope. The customer page shows those lines,
and offers approval of a daywork extra only while they match its revision.

Expand-only; no existing schema or data changes; rerun-safe. Forward fix
preferred. To roll back, unmount the daywork card and route and keep the rows
and audit history. No backfill.

Proofs: tools/v2/seed.integration.test.mjs "F7 daywork sheet …" and "F7 migration
2199 reruns …", plus FL guard cases and tools/v2/firm-lock/FL-F7.checks.mjs.
