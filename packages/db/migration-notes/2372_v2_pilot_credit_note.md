# 2372 — CREDIT-NOTE A: pilot credit notes (RED money)

Local V2 only: a no-op outside jobguard_v2_local, without the v2_practice_firm policy on app.job, 2308's invoice
number register, 2366's frozen document table or 2344's customer_invoice.v2_firm_key, or when not run by the bootstrap's
administrator pass. Bootstrap applies it after 2368. Running it twice changes nothing; a rerun of 2368 followed by 2372
(the bootstrap's order) leaves it as it was.

A builder corrects an issued final invoice (or an invoice for extra work) with a credit note. Main's
`app.issue_practice_customer_credit_note` keeps doing the money: the invoice's own VAT, cumulative rounding, the
credit never passing the invoice, the command replay.

- `app.customer_credit_note.v2_firm_key` (new, set only by trigger `v2_customer_credit_note_firm` from the credit's own
  invoice's `v2_firm_key`). Credit numbers are unique per firm (`customer_credit_note_number_per_firm`); a credit with
  no firm keeps a tenant-wide unique number (`customer_credit_note_number_no_firm`). Main's
  `customer_credit_note_tenant_id_credit_number_key` is dropped on the V2 database only.
- The credit routine gets one substitution: main's tenant-wide `customer_credit_note_sequence` and `DEMO-CN-` lines
  become `number:=app.v2_allocate_invoice_number(p_tenant,'credit',new_id);`, so a credit note takes the next number of
  the firm's one run, under the run's lock, inside the issuing transaction (a refused credit uses no number).
- 2366's kinds rule (`v2_pilot_invoice_document_kind`, 2368's name) also allows `credit`, and its insert guard accepts
  a credit row only for a credit note of the same job with the same number and firm.
- Trigger `v2_credit_within_charged` (review P1): a V2 final invoice's row holds the whole account before its stage
  deductions (`app.v2_final_invoice_deduction`). A credit may take at most the invoice's net, VAT and total less those
  deductions and earlier credits; otherwise `CREDIT_EXCEEDS_AVAILABLE_AMOUNT`. An invoice with no deductions is unchanged.

Deposit and stage invoices are not credited here (CREDIT-NOTE B, 2373). Rollback: drop the trigger and the two indexes
and restore main's constraint, which fails once two firms share a credit number; restore from backup instead (local V2 only).
