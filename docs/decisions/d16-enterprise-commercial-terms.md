# D16 — Enterprise commercial terms

- **Status:** `proposed`
- **Owner / required approver:** Founder (product/commercial) plus solicitor and accountant review
- **Policy version:** `enterprise_site_capture_policy_v2` (adds the yearly minimum; `enterprise_site_capture_policy_v1` stays on agreements already recorded under it)
- **Dated approver evidence:** None — v2 proposed on 2026-12-29 from Ben's choice of "10%, with a yearly minimum" (direction on pricing only, not approval to charge, publish or sign); revised on 2026-09-30 (7-job line, BUILD_PLAN rev 3.0 §1.3); proposed on 2026-09-28 by founder direction (BUILD_PLAN rev 2.5 §16). Direction is not approval; a future approval must identify approver, date, evidence URI/reference, and the exact policy version.
- **Applicable environment / jurisdiction:** synthetic_demo until approval; enterprise pilots and production charging need approval; United Kingdom
- **Source / supporting review:** `BUILD_PLAN.md` §§9.1.5–9.1.9 and 9.1.13; ENT-14 (rev 3.0); AGENTS.md §5.16; contract review by a solicitor; VAT and revenue treatment by an accountant (D02)
- **Executable feature gate:** `G1 plus a signed pilot agreement and DPA for real contractor data; G4-C for enterprise_fee_posting and enterprise_fee_collection; both require D16 (plus D02, D12)`

## Exact proposed policy

JobGuard earns 10% of the net (ex-VAT) value of site-originated extras that are approved, billed and paid. A site-originated extra was first raised in JobGuard by a site user, or surfaced by JobGuard and confirmed by the contractor; is not on the work order, quote or instructed schedule; and carries origin evidence (user, role, device, time, job, photo or note, and where possible the resident's confirmation). Never fee-bearing: original order lines, office entries, client-instructed variations, rejected, undone or unbilled extras, unpaid or pending amounts; reversals and credits reverse the fee. Origin is set once by the server and duplicates collapse. The fee is cumulative, exact-money and rounded once. The contractor pays this fee or its yearly minimum, whichever is bigger, never both. The only other charge is a one-off setup fee; there is no separate platform charge. Volume-banded rates are negotiable and recorded per contract version. The fee arises on paid amounts reconciled monthly from the contractor's billing and payment data, with audit rights both ways; This revision permits fees only on approved, billed and paid amounts; fee-on-invoice with true-up is outside its authorized scope and remains disabled. One monthly statement per contractor, invoiced by JobGuard. The contractor's approval chain alone makes an extra billable. Routing site extras around the app to avoid the fee is addressed by contract and advisory analytics; no signal creates a charge.

**Yearly minimum.** From £9,000 a year, excluding VAT. The amount is agreed with each customer and recorded on its agreement version; nothing sets or changes it automatically.

- The minimum year is twelve monthly statements from a start month written in the agreement. The default is three months after go-live.
- Minimum so far, at statement *k* of 12, is the yearly minimum × *k* ÷ 12, rounded once to the penny on the running figure, half to even.
- Fee so far is the total of the 10% lines on this year's statements, including reversals. For the top-up only, a total below zero counts as zero.
- Top-up so far is the minimum so far less the fee so far, or zero if the fee is ahead. Each statement bills that month's 10% lines plus the change in the top-up. When the fee catches up, top-up already billed is credited back.
- Total billed so far is therefore the bigger of the minimum so far and the fee so far, whenever the fee so far is zero or more. While refunds hold the fee so far below zero, the total is the minimum so far less that refund, so the contractor gets the refund in full. Fees later in the same year use the refund up: once the fee so far is back at zero, the total is the minimum again. Example with a £9,000 minimum: £500 of refunds at statement 1 bills £250; £600 of fees at statement 2 bills £1,250, which brings the total to £1,500.
- The top-up is its own statement line and ledger entry. It is never part of the fee base and never attached to an extra, job or client.
- Nothing carries into a later year. The minimum stops at the last statement issued, and top-ups already billed stay billed. A new agreement version starts its own minimum year.
- A free pilot has no minimum.

**Setup fee.** One-off, for every paying customer and never on a free pilot, excluding VAT: £3,000 at about 50 people, £6,000 at about 150 and £12,000 at about 400. Ben agreed the £3,000 to £12,000 range on 29 December 2026; the split by size is proposed. The amount is agreed with the customer and recorded on its agreement version. It is separate from the 10% fee and the yearly minimum: it counts towards neither, and is never part of the fee base. The stored agreement refuses it until ENT-TERMS.

Which firms are on this deal (founder decision 2026-09-30): the deal is per company, never per person. Firms that start above 7 jobs at once, or that want operatives logging extras, join this deal directly; a small-builder account that runs more than 7 jobs at once in any 2 of 3 consecutive monthly billing periods is moved to it with notice once this agreement and a data processing agreement are signed; jobs already live at the move finish on their original terms.

Founder direction 2026-09-30 (Command Center card `jobguard-open-policy-details`, "Accept as proposed"): a fee binds to the agreement version in force when the extra was raised, and the fee base never exceeds the approved value when the contractor bills more. This is direction, not formal approval evidence.

Open for approval: the formula for any volume bands (the fee engine refuses them until defined); whether there is a yearly charge for extra system links (not included); when the setup fee falls due; whether a refund should still reach the contractor in full when fees later in the same year use it up; the fixed price for councils; when the three-month delay starts for a pilot that becomes paid; part years; tax on the top-up and on credited top-ups; whether a fee binds to the agreement version in force when the extra was raised (reference choice) or when it was paid; whether the fee base is capped at the approved value when the contractor bills more; whether any volume bands or caps apply; implementation and contractual evidence for the fixed fee-on-payment rule; pilot-period terms; the baseline method used in pilots.

## Approval requirement

This record is not approval and must fail closed wherever its executable gate applies. Changing this policy requires a new version and must not rewrite historic terms or facts.
