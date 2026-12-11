# 2250 — Q152 no-VAT invoices (RED money)

Local V2 only: the migration is a no-op outside jobguard_v2_local, without the
v2_practice_firm policy on app.job or 2248's app.v2_final_deduction_text, or
when not run by the bootstrap's administrator pass. Bootstrap applies it after
2248. Running it twice changes nothing.

A builder who has recorded "not VAT-registered" (Q133's registration) now issues
deposit, stage and final invoices net only. The record is the issue command's
Q133 checklist row: its VAT number is NULL.

- `app.v2_invoice_vat_checklist.vat_number` and `app.v2_stage_invoice.vat_number`
  allow NULL (the GB format check still applies to a number).
- 2242's stage rule `tax_pence = (net_pence * 2 + 5) / 10` is replaced by
  `v2_stage_invoice_vat_rule`: that, or 0 when there is no VAT number.
- `app.v2_job_vat_mode(tenant, job, no_vat)` (not a definer; owned by
  jobguard_migration, granted to nobody): refuses `JOB_VAT_MODE_CHANGED` when the
  job already has a stage invoice in the other mode, or a final or supplementary
  invoice of 3p or more whose VAT says the other mode (VAT on 3p or more is never
  0). Its callers hold the job's issue lock (130).
- `app.v2_invoice_no_vat(tenant, job, command)` (definer, granted to nobody): the
  final invoice issue's mode from its checklist, checked against the job.
- Trigger `v2_stage_invoice_vat_mode` (after 2242's `v2_stage_invoice_issue_guard`
  by name, same lock 130) checks a new stage or deposit invoice's mode.
- `app.v2_vat_gate_hold` (2235) is redefined: the checklist must exist, and the
  firm's latest registration must still match it (registered with that number,
  or not registered when the checklist has none).
- `app.v2_final_deduction_text` (2248) is redefined: a no-VAT stage invoice
  prints its net only, and with no VAT anywhere the "Now due" lines print no VAT
  figure.
- The V2 copy of `app.issue_lock_bound_customer_invoice` gets two substitutions:
  one line straight after main's total check (which still compares the final
  account's full figures) sets VAT to 0 and the total to the net for a no-VAT
  issue, and the paper's `VAT GBP:` line prints only when VAT is charged.

Main's VAT rounding is unchanged: a registered builder's invoices are exactly as
before. Rollback: reverting needs the two columns NOT NULL again, which fails
once a no-VAT invoice exists; restore from backup instead (local V2 only).
