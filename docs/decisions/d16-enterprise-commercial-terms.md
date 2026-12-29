# D16 — Enterprise commercial terms

- **Status:** `proposed`
- **Owner / required approver:** Founder (product/commercial) plus solicitor and accountant review
- **Policy version:** `enterprise_recovery_share_policy_v2` (replaces `enterprise_site_capture_policy_v1`, which stays on agreements already recorded under it)
- **Dated approver evidence:** None — v2 proposed on 2026-12-29 from Ben's choice of package 2, "Share what we find" (direction on pricing only, not approval to charge, publish or sign); revised on 2026-09-30 (7-job line, BUILD_PLAN rev 3.0 §1.3); proposed on 2026-09-28 by founder direction (BUILD_PLAN rev 2.5 §16). Direction is not approval; a future approval must identify approver, date, evidence URI/reference, and the exact policy version.
- **Applicable environment / jurisdiction:** synthetic_demo until approval; enterprise pilots and production charging need approval; United Kingdom
- **Source / supporting review:** `BUILD_PLAN.md` §§9.1.5–9.1.9 and 9.1.13; ENT-14 (rev 3.0); AGENTS.md §5.16; contract review by a solicitor; VAT and revenue treatment by an accountant (D02)
- **Executable feature gate:** `G1 plus a signed pilot agreement and DPA for real contractor data; G4-C for enterprise_fee_posting and enterprise_fee_collection; both require D16 (plus D02, D12)`

## Exact proposed policy

A yearly licence by company size, plus a **Recovery share** of 20% of the paid extras that came through JobGuard, above the firm's own starting level. All prices exclude VAT.

| Size | Licence, first three customers | Full licence | Setup, once | Fixed price instead, no share |
|---|---|---|---|---|
| About 50 people | £9,000 | £12,000 | £3,000 | £15,000 |
| About 150 people | £22,000 | £28,000 | £6,000 | £40,000 |
| About 400 people | £43,000 | £55,000 | £12,000 | £90,000 |

- **Term:** 12 months, rising yearly with inflation. Extra system links are £1,200 a year each. Data is handed back free and there is no charge to leave.
- **Trial:** £2,000 for 60 days on one contract, taken off year one. No share is charged in the trial.
- **Starting level:** the net value of extras the firm billed per 100 jobs over its last 12 months, from its own invoices, agreed and recorded on the contract version before any share is worked out. The history must hold the invoiced net amount of every extra and cover 12 whole months; the import also accepts 6 to 11 months, but only for looking at, never for a share. An incomplete history gives no starting level, so no share.
- **Sum for the contract year:** take the paid extras that came through JobGuard on the year's counted jobs, and subtract the starting level for the same number of jobs. The share is 20% of what is left, never below zero. Extras the office logs itself this year count on neither side, so they never raise or lower the share. It is cumulative, exact and rounded once.
- **Cap:** the year's share never exceeds twice that year's licence.
- **Statement:** one monthly recovered-extras statement per contractor. The customer confirms or disputes each line, disputed lines come off the bill, and refunds, credits and a higher job count reverse the share through linked entries.

What came through JobGuard: an extra first raised in JobGuard by a site user, or surfaced by JobGuard and confirmed by the contractor. It is not on the work order, quote or instructed schedule, and it carries origin evidence (user, role, device, time, job, photo or note, and where possible the resident's confirmation). Never share-bearing: original order lines, office entries, client-instructed variations, rejected, undone or unbilled extras, unpaid or pending amounts. Origin is set once by the server and duplicates collapse. The share arises only on approved, billed and paid amounts, reconciled monthly from the contractor's billing and payment data, with audit rights both ways. Fee-on-invoice with true-up is outside the authorized scope and remains disabled. The contractor's approval chain alone makes an extra billable. Routing site extras around the app to avoid the share is addressed by contract and advisory analytics; no signal creates a charge.

Which firms are on this deal (founder decision 2026-09-30): the deal is per company, never per person. Firms that start above 7 jobs at once, or that want operatives logging extras, join this deal directly; a small-builder account that runs more than 7 jobs at once in any 2 of 3 consecutive monthly billing periods is moved to it with notice once this agreement and a data processing agreement are signed; jobs already live at the move finish on their original terms.

Founder direction 2026-09-30 (Command Center card `jobguard-open-policy-details`, "Accept as proposed"): a fee binds to the agreement version in force when the extra was raised, and the fee base never exceeds the approved value when the contractor bills more. This is direction, not formal approval evidence.

Open for approval: whether office-logged extras should count towards the growth above the starting level (reference choice: no, which charges the customer least); which jobs count in the year; whether setup also applies to the fixed price (reference choice: yes); the formula for any volume bands or minimums (the fee engine refuses them until defined); whether a fee binds to the agreement version in force when the extra was raised (reference choice) or when it was paid; whether the fee base is capped at the approved value when the contractor bills more; whether any volume bands apply; minimum commitments; implementation and contractual evidence for the fixed fee-on-payment rule; pilot-period terms; the exact method behind the starting level.

## Approval requirement

This record is not approval and must fail closed wherever its executable gate applies. Changing this policy requires a new version and must not rewrite historic terms or facts.
