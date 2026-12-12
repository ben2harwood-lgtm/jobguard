# 2252 — Q133 VAT safety gate on a V2 invoice issue (RED money)

Local V2 only: the migration is a no-op outside jobguard_v2_local or without the
v2_practice_firm policy on app.job. Bootstrap applies it after 2229. Two new
relations:

- app.v2_firm_vat_registration: the firm's VAT registration as immutable
  revisions (revision n points at n - 1). Registered means a GB number of 9 or 12
  digits; not registered means no number. Format only, no check-digit test.
- app.v2_invoice_vat_checklist: the builder's standard-rated answers for one V2
  invoice issue command, with the registration revision and number they were
  given against. Written before the issue, so every issued V2 invoice has its
  answers kept.

Both: FORCE RLS keyed by tenant and bound firm; the registration also has the
restrictive firm_key lock, and the checklist the restrictive v2_practice_firm job
lock (2106's job-bound shape); migration ownership; runtime SELECT/INSERT only.
Each also has a read-only owner policy for jobguard_migration in the practice
tenant, so 2253's issue-time hold (a migration-owned definer) can re-read them
inside the issuing transaction (desktop Codex review, 11 Dec).
No routine, no role, and no change to main's invoice tables, tax policy or
rounding: the gate only refuses, it never sets a rate.

Builder-only: the routes resolve the firm's owner (app.v2_work_plan_editor)
before any read or write. Actor ids are the person's real membership.

Expand-only. Restart bootstrap is safe. Forward fix preferred; to roll back,
disable the V2 issue command and keep the rows (issue stays refused).

Renumbered 9 Dec 2026: was 2206 (briefly 2230) while stacked on Q74 B1-D; re-cut on v2/main with Q150 after B1 (2222/2223) and B2 (2229) landed. The SQL bytes are unchanged; its comments still name the old numbers.
