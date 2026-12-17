# JobGuard Enterprise R1 acceptance suite v1 (H3): fixtures and expected outcomes

Status: DRAFT for review, 5 December 2026. Enterprise R1 plan section H, piece H3: "Define fixtures and expected outcomes now; run each as its components arrive; finish on the assembled candidate." All names, companies and amounts are made up, and the suite stays synthetic (see the last section of the H1 scenario).

Built on the H1 shared scenario, `docs/planning/enterprise-r1-shared-scenario-v1.md`, pinned at `24bb45f19ff23f989394f889f13c77cf75a0d4a1` (PR #1200). If the scenario changes, this file and its fixture change with it in review.

## What is here

- **Fixture**: `docs/fixtures/enterprise-r1-acceptance-v1.json`. The cast, the approval rules (`referenceApprovalRulesV1`), the money (£500 first request, £300 approved; invoice £300, payments £200 and £100, a £50 credit, a reversal of the £100 payment), the expected positions (billed £250, paid £200, outstanding £50), the dashboard figures and the fee-statement rule, plus one entry per acceptance case.
- **Guard test**: `packages/core/src/enterprise-r1-acceptance.test.ts`. It proves that:
  - the money adds up;
  - both requests go to the commercial manager under the reference rules (the surveyor is the alternate, and there is no client approval), while £250 itself stays with the supervisor;
  - every family 1-12 is present;
  - each status follows the rule below;
  - every cited evidence file exists;
  - every case appears in this table with the same status.

## Status rule

- **covered**: tests already prove the expected outcome, on other synthetic data. Moving them onto the H1 cast and the assembled candidate is the remaining H3 run.
- **partial**: tests prove part of it, and the named dependency is needed for the rest.
- **pending**: not yet testable. The dependency is named, and nothing is claimed as passed.

Today: 19 covered, 2 partial, 0 pending.

## Cases

| Case | Family | H1 steps | Expected outcome | Status | Evidence today | Depends on |
|---|---|---|---|---|---|---|
| H3-1.1 | 1. Included work mistaken for an extra | 4 | The entitlement screen shows the contract version's inclusionRule.clause; a priced binding flagged by the clause cannot be approved until a surveyor records 'additional' with a reason on the current binding. | covered | `packages/db/test/extra-entitlement-decision.integration.test.ts`<br>`packages/db/test/extra-commercial-reads-entitlement.integration.test.ts` | - |
| H3-1.2 | 1. Included work mistaken for an extra | 5 | The £300 revision needs its own entitlement decision; the decision on the £500 binding does not carry over. | covered | `packages/db/test/extra-entitlement-decision.integration.test.ts` | - |
| H3-2.1 | 2. Unknown rates and prices | 3 | A line with no known rate reads 'unknown', never £0; a quoted price carries its saved basis and names its pricing evidence. | covered | `packages/db/test/extra-price-rules-v2.integration.test.ts`<br>`packages/core/src/extra-commercial-reads.test.ts` | - |
| H3-3.1 | 3. A £500 request becomes a £300 approved revision | 5 | £500 is above the £250 proceed limit, so the step is the commercial manager (surveyor alternate) and no client approval; Leah rejects with a reason; the £300 revision is approved; history keeps firstRequestedNetPence 50000 and the approved 30000. | covered | `packages/core/src/enterprise-r1-acceptance.test.ts`<br>`packages/db/test/extra-approval-chain.integration.test.ts`<br>`packages/db/test/extra-commercial-reads.integration.test.ts`<br>`packages/db/test/extra-evidence-rejection.integration.test.ts` | - |
| H3-3.2 | 3. A £500 request becomes a £300 approved revision | 5 | Before Leah acts on each request, her evidence list shows the one photo the quoted basis names, as basis_evidence with its id and hash, and no origin_photo (the capture note is text only; the second photo and the voice note stay on the scope item). | covered | `packages/db/test/extra-evidence-rejection.integration.test.ts`<br>`packages/db/test/extra-commercial-reads-entitlement.integration.test.ts` | - |
| H3-4.1 | 4. Duplicate claims found before or after billing | 6 | Femi's office extra linked as a duplicate of Sam's counts once everywhere. | covered | `packages/db/test/extra-duplicate-candidates.integration.test.ts`<br>`packages/db/test/duplicate-canonical-guard.integration.test.ts`<br>`apps/web/e2e/ENT-5-duplicate-candidates.spec.ts` | - |
| H3-4.2 | 4. Duplicate claims found before or after billing | 6 | A duplicate link made against a stale candidate group (changed or resolved since it was shown) is refused and writes nothing. | covered | `packages/db/test/extra-duplicate-candidates.integration.test.ts` | - |
| H3-5.1 | 5. Mixed invoices, part payments, credits and reversals | 9 | Invoice £300, payments £200 and £100, a £50 credit on the line and a reversal of the £100 payment give billed £250, paid £200, outstanding £50; the connector carries status, not money. | covered | `packages/core/src/enterprise-r1-acceptance.test.ts`<br>`packages/db/test/connector-expected-outcomes-billing.integration.test.ts`<br>`apps/api/src/contractor/connector-expected-outcomes.test.ts` | - |
| H3-5.2 | 5. Mixed invoices, part payments, credits and reversals | 10 | Leah's dashboard shows captured £300, approved £300, billed £250, paid £200 with drill-downs; Femi gets NOT_FOUND from the dashboard and follows the extra in the claim record; held allocation runs are flagged, not guessed. | covered | `packages/db/test/enterprise-dashboard-stored.integration.test.ts`<br>`packages/db/test/extra-commercial-reads.integration.test.ts` | - |
| H3-6.1 | 6. Imported work re-entered on a phone to manufacture fee eligibility | 7 | An imported item re-entered on a phone is refused as fee-eligible; its origin stays imported. | covered | `packages/db/test/extra-origin.integration.test.ts`<br>`packages/core/src/extra-origin.test.ts`<br>`packages/core/src/enterprise-domain/origin.test.ts` | - |
| H3-7.1 | 7. Access changing while sessions, queues and exports exist | 12 | Femi's export authority is revoked and her pending export is refused; Sam's queued upload stays valid. | covered | `packages/db/test/contractor-billing-delivery.integration.test.ts`, `packages/db/test/scim-deactivation-access.integration.test.ts`, `packages/db/test/native-capture-cover.integration.test.ts` | - |
| H3-7.2 | 7. Access changing while sessions, queues and exports exist | 12 | Priya's browser session reads the job before her branch move and is refused after it, at the defined enforcement point. | covered | `packages/db/test/access-removal.integration.test.ts` | - |
| H3-7.3 | 7. Access changing while sessions, queues and exports exist | 12 | Priya's phone upload begins before the move and cannot finalize after it. | covered | `packages/db/test/h3-branch-move-upload.integration.test.ts` | - |
| H3-7.4 | 7. Access changing while sessions, queues and exports exist | 12 | Alex (other branch) and Southbank get the same answer for Harbour's job as for a job that does not exist. | covered | `packages/db/test/enterprise-separation.integration.test.ts` | - |
| H3-8.1 | 8. Interrupted offline capture and uploads | 2 | The note and three uploads queue offline and resume after a dropped connection; each verified upload is bound to the extra's scope item. | covered | `packages/core/src/offline-client-queue.test.ts`<br>`packages/core/src/offline-reconciliation.test.ts`<br>`apps/mobile/src/composition-restart.test.ts`<br>`packages/db/test/h3-offline-capture-binding.integration.test.ts` | - |
| H3-9.1 | 9. Uncertain connector delivery | 1 | A repeat delivery of WO-1001 gives the same staged receipt; after promotion there is one job and one unchanged order revision. | covered | `packages/db/test/connector-expected-outcomes.integration.test.ts`<br>`packages/db/test/connector-intake-freeze.integration.test.ts` | - |
| H3-9.2 | 9. Uncertain connector delivery | 8 | An unknown export delivery is reconciled, not resent; a confirmed one is kept; a retry happens only after definitive non-acceptance and a fresh authority check; a staged acknowledgement alone never settles delivery. | covered | `packages/db/test/contractor-billing-delivery.integration.test.ts`<br>`packages/db/test/connector-export-delivery-staging.integration.test.ts` | - |
| H3-10.1 | 10. Free-pilot protection | 11 | Outside the synthetic practice database every fee derive, accrue and post refuses with FEE_GATE_CLOSED before reading tenant data, so a pilot posts no accrual, top-up, platform invoice or collection, even after retries; the illustrative statement only shows figures. (Practice posting exists inside jobguard_synthetic_demo only.) | covered | `packages/db/test/enterprise-fee-production.integration.test.ts`<br>`packages/core/src/enterprise-fee-statement.test.ts` | - |
| H3-11.1 | 11. Restore and safe resumption | 13 | After a restore mid-flow only queued work whose owner is still authorised resumes, after reconciliation, and nothing is delivered twice. | partial | `packages/db/test/commercial-outbound-pause-upgrade.integration.test.ts`<br>`packages/db/test/contractor-billing-delivery.integration.test.ts`<br>`packages/db/test/restore-rehearsal.integration.test.ts` | B1 environment and B3 restore exercise on it |
| H3-12.1 | 12. Accessibility and onboarding | 14 | The office approvals screen and the client approval page meet the WCAG 2.2 AA rules axe can test, with keyboard reach and visible focus, at 360 and 1280 wide. | covered | `apps/web/e2e/ENT-F8-accessibility.spec.ts` | - |
| H3-12.2 | 12. Accessibility and onboarding | 14 | Sam's phone screens, the D6 exceptions screen and the C4 sign-in pages pass the same checks; a human evaluation records the result. | partial | `apps/web/e2e/ENT-F8-accessibility.spec.ts`<br>`apps/web/e2e/ENT-D6-connector-exceptions.spec.ts` | E-series native checks on the phone app; F8 human evaluation |

## Next

1. As each dependency lands (#1190, #1196 and #1214, C2, E1, supervisor native upload, D6, B1 and B3, the D16 pilot terms), the PR that lands it moves its case to covered or partial here, cites its test, and the guard test checks the citation.
2. The assembled-candidate run (H2 and H3) replays each covered case on the H1 cast, using the fixture's amounts, and records the result against the case id.
3. The F8 human evaluation and the native checks are recorded under H3-12.2.
