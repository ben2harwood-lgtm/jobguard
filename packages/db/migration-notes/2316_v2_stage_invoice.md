# 2316 — Q149 V2-K5B-2 stage and deposit invoices (RED money)

Local V2 only: the migration does nothing outside jobguard_v2_local or without the V2 bootstrap's administrator pass.

- `app.v2_stage_invoice`: one exact K5B-1 draft issued as a VAT invoice. One issue per draft (unique on the draft key,
  FK to the draft). VAT is main's standard rate, net / 5 half up, enforced by a CHECK. The number comes from Q150's
  per-firm run, taken inside a BEFORE INSERT trigger (`app.v2_stage_invoice_number` refuses outside a trigger), so no
  number is taken without a row and a refused issue takes none. The trigger also refuses once the job has a final
  invoice (main's per-job issue lock orders the two) and a withdrawn draft or one whose amount differs.
- `app.v2_stage_invoice_payment` / `_reversal`: main's receipt rules (0749): attested, manual provenance, 1p to £10bn per
  receipt and per invoice's active total, five methods, trimmed reference, reversal reason 3-240, one reversal per
  payment. More than the total is kept as credit.
- `app.v2_final_invoice_deduction`: written inside main's final invoice issue (one added line in the V2 copy of
  `app.issue_lock_bound_customer_invoice`, after 2308's) with each issued stage invoice's number, net and VAT copied
  from its row. Main's customer_invoice keeps full figures; V2 reads due = full less deductions (stage invoice view,
  chase balance, DF-11 accounts export). A final invoice smaller than its deductions is refused.
- Codex review: the row needs the builder's approved Decision for that exact issue (`authorization_id`, FK to
  `app.action_authorization`: action `v2_stage_invoice.issue`, request digest, draft number, total, not
  revoked or expired; recorded under the practice membership, as main's practice final invoice is) and the command's VAT checklist (same number, registration revision and digest, a registered
  revision). The trigger refuses a direct insert without them (`STAGE_INVOICE_UNAUTHORIZED`).
  Runtime can't write approvals (0557), so `app.v2_stage_invoice_approve` (definer) makes the Decision, its approved
  resolution and the authorization, only for a command that passed this firm's VAT gate on the job and isn't issued,
  taking the checklist's digest. The checklist must name the row's builder.
- An issue and a withdrawal of the same draft both take `app.v2_stage_draft_lock`, so the second waits and sees the
  first: a draft is never both issued and withdrawn.
- An issued draft can't be withdrawn. All four tables are insert-only and firm-locked (RESTRICTIVE firm key); the stage
  invoice also needs a job the runtime can see.
- Credit notes on V2 stay unreachable (Q133), so a stage invoice is never credited: REAL-ISSUE BLOCKER for a later piece.
