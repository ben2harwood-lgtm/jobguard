# 2373 — CREDIT-NOTE B: credit notes for deposit and stage invoices (RED money)

Local V2 only: a no-op outside jobguard_v2_local, without the v2_practice_firm policy on app.job, 2322's stage invoice
table or 2366's frozen document table, or when not run by the bootstrap's administrator pass. Bootstrap applies it after
2372 (late V2 migrations run in number order). Running it twice changes nothing.

A builder corrects an issued deposit or stage invoice with a credit note. Main's credit notes belong to main's final
invoices, so a stage credit note is a V2 row shaped like 2322's stage invoice.

- `app.v2_stage_credit_note` (new): insert-only (2322's `v2_stage_invoice_immutable` trigger), forced RLS keyed by the
  bound firm, plus the RESTRICTIVE `v2_practice_firm` job rule. Runtime may SELECT and INSERT; the owner may only read
  it, for the bound firm (the deduction writer and the printed lines run as the owner). Positive amounts: what is taken
  off. Unique per command, per approval, and per firm number (two firms with the same prefix never clash).
- `app.v2_stage_credit_number` (trigger-only definer): the number comes from the firm's one run
  (`app.v2_allocate_invoice_number(..., 'credit', id)`), inside the insert, so a refused credit uses no number.
- `app.v2_stage_credit_approve` (definer): the builder's press of Issue creates and approves the Decision for this exact
  credit (digest and total), for the firm's own stage invoice on the job and an unused command, as 2322's
  `v2_stage_invoice_approve` does for an issue (AGENTS 5.3).
- `app.v2_stage_credit_guard` (BEFORE INSERT, as the caller): under the job's issue lock (2322's key 130, which main's
  final issue also takes) it refuses once the job has a final invoice (`STAGE_CREDIT_AFTER_FINAL`; that invoice already
  took the stage invoice off), refuses a credit past the net left (`CREDIT_EXCEEDS_AVAILABLE_AMOUNT`), requires main's
  VAT rule (half up on the cumulative credited net; exactly the VAT left for the credit that reaches the full net; none
  without a VAT number) or refuses `STAGE_CREDIT_VAT_CHANGED`, checks the approval, sets the date (London) and number.
- `app.v2_record_final_deductions` (2323's body): each stage invoice is deducted at the net and VAT left after its
  credit notes; one credited in full is not deducted.
- `app.v2_final_deduction_text` (2324's body): the same figures on the printed lines, which name the credit notes.
- `app.v2_pilot_invoice_document_guard` (2372's body): a credit document may also be a stage credit note of the job,
  same number, firm and amounts (positive), one line of its net.

Nothing in main's tables or routines changes. The accounts export lists each stage credit note as a credit note row
(negative, as every credit note there), and the job's money views take it off the stage invoice's balance.

## Review round 2 (Codex BC1/BA3)
- The approval names the exact credit. `app.v2_stage_credit_approve(job, stage, command, request digest, net, VAT, reason,
  credential digest)` takes the builder from the bound session (2003's `v2_work_plan_editor`), never from the caller. Its
  content hash is `app.v2_stage_credit_binding(...)` of the job, stage invoice, command, builder, net, VAT, reason and
  request digest. The insert trigger works the binding out again from the row, so an approval for one credit can't be
  used for another stage, amount, reason, command or builder. The old five-argument approve is dropped.
- A stage invoice with no kept copy can't be credited in the pilot (`STAGE_CREDIT_NO_COPY`), and the read says so.
