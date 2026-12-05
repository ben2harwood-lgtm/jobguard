# JobGuard Enterprise R1 shared scenario v1 (H1)

Status: AGREED BASELINE for R1 builders, 5 December 2026. Every R1 workstream builds towards this one story. The H3 acceptance suite (Enterprise R1 plan, section H) tests its variations. All names, companies and amounts are made up.

## The cast

- **Northgate Repairs Ltd**: the contractor (tenant), one region, two branches, a team per branch. Northgate bills Harbour.
- **Harbour Housing**: the client, with one contract on reference approval rules: proceed limit £250; up to £250 a supervisor approves; above £250 a commercial manager approves (surveyor as alternate); no client approval.
- **Sam** (operative, assigned to the job), **Priya** (supervisor), **Owen** (surveyor), **Leah** (commercial manager, with a dashboard grant), **Femi** (finance, tenant level), **Alex** (read-only, other branch).
- A second contractor, **Southbank Maintenance**, exists only to prove it never sees any of this.

## The story

| Step | What happens | Contracts and pieces it uses | H3 family |
|---|---|---|---|
| 1. Order | Work order WO-1001 (kitchen leak, flat 4) arrives from Harbour's system as a staged connector receipt. An authorised promotion/import turns it into one job. A repeat delivery gives the same staged receipt, and after promotion there is still one job and one unchanged order revision. (If WO-1001 needs a new fixture mapping, that mapping is a dependency.) | Connector intake (`connector-intake-freeze-v1`, A4c); promotion per `connector-capabilities-v1`; D2 expected outcomes; D3/D4 | 9 |
| 2. Capture | On site Sam finds rotten skirting behind the units. He logs an extra on the phone (`log-site-extra.v1`, text only) and takes two photos and a voice note. The phone is offline: the note and the three uploads queue and resume after a dropped connection. Each verified upload is bound to Sam's extra (or its scope item), and H3 checks those links after reconnect. | `log-site-extra.v1`, `offline-upload.v1`, `native-capture-upload.v1` (`phone-command-freeze-v1`, A4b); E1 native build | 8 |
| 3. Price | Owen prices the extra with one quoted basis of £500 (a line with no known rate shows "unknown", never £0). | Pricing contract v2 with basis on every price (CC-S1, `extra-price-rules-v2`) | 2 |
| 4. Included or extra | The contract's rate list says "includes making good up to 1 m". Owen reads the inclusion clause and, on the current priced binding, records the entitlement decision `additional` with the reason. | Rate-list import v2 "includes" text (CC-I1); `decide-extra-entitlement.v1` (`extra-entitlement-v1`) | 1 |
| 5. Approval | £500 is above £250, so it goes to Leah, who rejects it with a reason (labour not justified). Owen answers the rejection with a £300 revision (`revise-extra.v2`), which needs its own entitlement decision. Leah then approves the £300 request. The history keeps both: `firstRequestedNetPence` 50000 and the approved £300. | Approval chain (0158), evidence list and rejection reasons (CC-S2b), `extra-commercial-reads-v1` (the existing £500-to-£300 example) | 3 |
| 6. Duplicate | Priya logs the same skirting again from the office. It is marked as a duplicate of Sam's extra (`mark-duplicate.v1` today) and counts once everywhere. Binding the duplicate link to the displayed request id (0791) is a pending dependency; until it lands, H3 cannot test stale-request refusal. | `extra-approval-chain-repository` (`mark-duplicate.v1`); 0791 pending | 4 |
| 7. Re-entry attempt | Someone re-enters an imported item on a phone to make it look newly found. It is refused as fee-eligible. | Origin persistence, D16 fee rules | 6 |
| 8. Export | Femi finalises and authorises the exact ENT-6 billing export carrying the approved £300. An unknown delivery outcome is reconciled, not resent; a confirmed delivery is kept; a retry happens only after definitive non-acceptance and a fresh authority check. A staged D5 acknowledgement alone never settles delivery. | `contractor-billing-persistence-v1` (ENT-6 export), `connector-export-delivery-v1` (D5) | 9 |
| 9. Billing facts | Northgate bills Harbour. Femi imports the ENT-6 invoice composition (one zero-VAT line, £300), the payments (£200, then £100), a £50 credit bound to the invoice line and a reversal bound to the £100 payment, and links each matching connector event (the connector carries status, not money). Final position: £250 billed, £200 paid, £50 outstanding. | `contractor-billing-v1`, `connector-billing-status-v1` (D5), billing allocation | 5 |
| 10. Reconcile | Leah, with a covering dashboard grant, sees captured £300 and approved £300 (the dashboard uses the extra's latest priced binding; the £500 first request is in the request history), and billed £250 and paid £200, each with a drill-down to its sources. Femi (finance has no `dashboard.read`; the dashboard answers NOT_FOUND) follows the same extra end to end in the claim record. Held allocation runs are flagged, not guessed. | Enterprise dashboard (F6), claim record (F5) | 5 |
| 11. Fee statement | An illustrative fee statement is shown. In R1 it posts nothing: no accrual, top-up, platform invoice or collection, even after retries. | `enterprise-fee-statement-v1` | 10 |
| 12. Access changes | Priya moves to the other branch. Her own job-scoped actions on Harbour's job (an open browser session, her phone session and her own queued upload) are refused at the defined enforcement point. Separately, Femi's export authority is revoked and her pending export is refused. Sam's queued upload stays valid because his authority did not change. Alex (other branch) and Southbank never see the job; asking about it gets the same answer as asking about a job that does not exist. | C2 removal; C5 separation registry; A4a authority freeze | 7 |
| 13. Restore | The service is restored from backup mid-flow. Only queued work whose owner is still authorised resumes, after reconciliation, and nothing is delivered twice. | Restore runbook, `commercial-outbound-pause`; durable phone queue | 11 |
| 14. Accessibility | Each screen Sam, Owen, Leah and Femi used works by keyboard and screen reader. | F-series screens | 12 |

## How builders use this

- Name fixtures after this cast and these amounts where it helps, so tests across workstreams describe the same job.
- A piece is "towards H1" when it makes one of the steps above real on the assembled candidate. Record which step(s) in the PR body.
- Changes to the story go through review like any contract: add a row or a v2, do not silently change amounts that existing fixtures rely on.
- H3 stays synthetic. Landing D1 and C1 is not enough to switch to a real customer: any customer rehearsal also needs the separate enterprise real-data gate (G1, a signed pilot agreement and the data agreement; see `docs/decisions/d16-enterprise-commercial-terms.md`).
