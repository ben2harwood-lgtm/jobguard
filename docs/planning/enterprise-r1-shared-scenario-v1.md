# JobGuard Enterprise R1 shared scenario v1 (H1)

Status: AGREED BASELINE for R1 builders, 5 December 2026. Every R1 workstream builds towards this one story. The H3 acceptance suite (Enterprise R1 plan, section H) tests its variations. All names, companies and amounts are made up.

## The cast

- **Northgate Repairs Ltd**: the contractor (tenant), one region, two branches, a team per branch.
- **Harbour Housing**: the client, with one contract on reference approval rules: proceed limit £250; up to £250 a supervisor approves; above £250 a commercial manager approves (surveyor as alternate); no client approval.
- **Sam** (operative, assigned to the job), **Priya** (supervisor), **Owen** (surveyor), **Leah** (commercial manager), **Femi** (finance, tenant level), **Alex** (read-only, other branch).
- A second contractor, **Southbank Maintenance**, exists only to prove it never sees any of this.

## The story

| Step | What happens | Contracts and pieces it uses | H3 family |
|---|---|---|---|
| 1. Order | Work order WO-1001 (kitchen leak, flat 4) arrives from Harbour's system and creates the job. A repeat delivery of the same order changes nothing. | Work-order import; D2 expected outcomes; D3/D4 connector intake (`connector-intake-freeze-v1`) | 9 |
| 2. Capture | On site Sam finds rotten skirting behind the units. He logs an extra on the phone with two photos and a voice note. The phone is offline; the note and photos queue and upload later, resuming after a dropped connection. | `log-site-extra.v1`, `offline-upload.v1`, `native-capture-upload.v1` (`phone-command-freeze-v1`, A4b); E1 native build | 8 |
| 3. Included or extra | The contract's rate list says "includes making good up to 1 m". The extra shows that text, and the decision records why this is not included work. | Rate-list import v2 "includes" text (CC-I1); entitlement decision (CC-S2a) | 1 |
| 4. Price | Owen prices it from the rate list: 6 m of skirting at £50/m = £300, plus labour, request £500. A line with no known rate shows "unknown", never £0. | Pricing contract v2 with basis on every price (CC-S1) | 2 |
| 5. Approval | £500 is above £250, so it goes to Leah. She approves a revision at £300 (rejecting the labour line with a reason). Both the £500 request and the £300 approval stay visible. | Approval chain (0158), evidence list and rejection reasons (CC-S2b), held price correction (#1158) | 3 |
| 6. Duplicate | Priya logs the same skirting again from the office. It is linked as a duplicate of Sam's extra and counts once everywhere. | Duplicate link bound to the displayed request (0791) | 4 |
| 7. Re-entry attempt | Someone re-enters an imported item on a phone to make it look newly found. It is refused as fee-eligible. | Origin persistence, D16 fee rules | 6 |
| 8. Export | The approved £300 goes out on the accounting export. A delivery whose outcome is unknown is retried with the same identity and never charged twice. | `accounting-export-v1`, `connector-export-delivery-v1` (D5) | 9 |
| 9. Billing status | Harbour invoices £300, pays £200, then pays £100; later a £50 credit and a reversal of the second payment arrive. Every status is applied once, in order of fact, not of arrival. | `connector-billing-status-v1` (D5), billing allocation | 5 |
| 10. Reconcile | Femi opens the dashboard: captured £500, approved £300, billed and paid figures that tie to each invoice, credit and payment fact, with a drill-down to every source. Held allocation runs are flagged, not guessed. | Enterprise dashboard (F6), claim record (F5) | 5 |
| 11. Fee statement | An illustrative fee statement is shown. In R1 it posts nothing: no accrual, top-up, platform invoice or collection, even after retries. | `enterprise-fee-statement-v1` | 10 |
| 12. Access changes | Mid-story Priya moves to the other branch. Her open browser session, phone session, queued uploads and a pending export all lose Harbour's job at the defined enforcement point. Alex (other branch) and Southbank never see it; asking about it gets the same answer as asking about a job that does not exist. | C2 removal; C5 separation registry; A4a authority freeze | 7 |
| 13. Restore | The service is restored from backup mid-flow; the queued phone upload and the pending export resume safely without duplicates. | Restore runbook; durable phone queue | 11 |
| 14. Accessibility | Each screen Sam, Owen, Leah and Femi used works by keyboard and screen reader. | F-series screens | 12 |

## How builders use this

- Name fixtures after this cast and these amounts where it helps, so tests across workstreams describe the same job.
- A piece is "towards H1" when it makes one of the steps above real on the assembled candidate. Record which step(s) in the PR body.
- Changes to the story go through review like any contract: add a row or a v2, do not silently change amounts that existing fixtures rely on.
- Steps that need a named customer (real connector interface, real sign-in) run on the synthetic stand-ins until D1 and C1 land.
