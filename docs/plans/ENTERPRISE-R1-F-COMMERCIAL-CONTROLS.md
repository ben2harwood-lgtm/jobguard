# Enterprise R1: specific build plan for the commercial controls (F1, F2, F3, F4, F5), revision 2

28 November 2026. Written by Claude Fable for checking by Astra, then building by Claude Code on Opus 5.5. Parent plan: `docs/plans/ENTERPRISE-R1-PLAN.md` (branch `enterprise/r1-plan`), workstream F. Facts were read from `origin/main` `daaa927c`.

**Status: checked. Astra's first check was NOT READY with eight amendments; its re-check of revision 2 was READY WITH CHANGES with five clarifications, all applied here (revision 3). Builders may start.** Astra's replies are in `reports/astra-replies/ep-f-plan-check-1.md` and `-2.md`.

## 1. What these pieces are for

An extra must never become money owed just because work happened. Someone with authority has to be able to see what was ordered, decide the work is genuinely additional, price it on a recorded basis, and leave a trail anyone can follow from the order to the payment.

## 2. What exists and what is missing (verified on main)

| Piece | Exists | Missing |
|---|---|---|
| F1 Is it really extra? | Order check before logging (new / more than ordered / already on order), repeated in the database at pricing. Rate basis stored for first-revision, server-priced extras (`extra_sor_revision`). Contract and rule versions frozen per request. Duplicate candidates between extras, already shown on the contractor approvals screen. | No combined, revision-specific entitlement context: no order line, quantities, rate item, coverage or versions on the supervisor, client or customer screens. No flag for doubtful cases. No recorded, reasoned decision. Nothing records whether the contract's rates include ancillary work. `sor_item` has no "what this rate includes" text. |
| F2 Asked against approved | Immutable revisions, bindings, requests, step facts and outcomes. An approver can only approve or reject the exact amount. A new amount arrives only as a surveyor's revision and a fresh request. A stale request is refused. The customer screen shows its own past decisions. | No reason recorded for a revision and no link to the rejection it answers. In practice one rejection code (`not_agreed`). No complete asked-against-approved history. The evidence in front of the approver is not referenced from the request. |
| F3 No rate code | Free-text capture with no code stays unpriced. A surveyor can set any positive net. Unpriced counts as above every threshold. | `extra_pricing_basis` accepts only `server_sor` at revision 1 with a `LogSiteExtra` receipt (`0140:218-224`); `extra_sor_revision` is first-revision-only (`0140:13`). A manual price has no saved basis. The Northside price and revise routes multiply rate by quantity in JavaScript, ignore the tendered adjustment, and discard the chosen code and quantity. Pricing, revising and contractor rejection are callable only through the Northside practice routes (client rejection has its own routes). |
| Approval paths | Human approval (`xa_approve`), client decision (`xa_client_decide`), and **automatic approval inside `xa_open_request`** when the contract's rules need no human step (`0158:215`). | — |
| F4 Owner and next action | Approval queue for pending steps, filtered by role. Billing reconciliation per export line. | Nothing is queued while an extra waits for evidence, pricing, submission, an entitlement decision or duplicate resolution. No next action. |
| F5 Claim record | The whole chain is linked by keys, from origin to fee contribution. A per-extra event log. Evidence packs and a bundle check. | No per-extra history read or screen. No search over extras. No export: packs are held, bundle bytes are not exposed, and the Q14 ruling refuses client history export. |

## 3. Rules these pieces must not break

- An approval or rejection binds to the exact request, revision hash, net amount and step. No path approves a changed amount.
- Revisions, bindings, requests, step facts, outcomes, links, dispositions and events are append-only.
- Nothing here changes origin or its fee treatment. An entitlement decision never makes an extra site-originated or fee-bearing.
- Money is whole pence from 1 to 1,000,000,000,000, computed in the database with exact arithmetic, half-even. No zero price. Unknown stays unknown.
- The client never submits an amount.
- Existing separation is kept as it is: the raiser cannot approve; one person holds one step slot across revisions; no self-approval. This plan adds no new separation rule.
- Duplicate resolution stays its own control: an exact-snapshot decision by someone who neither reported nor priced a member. An entitlement decision never dismisses a duplicate candidate and never unblocks export.
- Withdrawal is possible only from `logged` or `awaiting_approval`, as now.
- Client reads stay behind the existing client link and session authority, including Q14's current-authority checks. The client never sees the contractor's claim record, fees, statements, other clients or any search.
- Resident contact stays out of lists, searches, exports, logs and audit payloads. Free text entered here lives in tenant tables under row-level security; audit payloads carry its hash only.
- The contract version is fixed per request and never replaced by a newer one. T and Y threshold comparisons, equality behaviour and unpriced handling are untouched; entitlement is neither permission to proceed nor a reading of T or Y.
- Q14 and Q15 stay as ruled until piece A3 changes them.
- Every leaf runs on made-up data only. None opens a gate. Real use needs Gate G1.

## 4. Design

### 4.1 A pricing basis on every price (F3)

**A versioned contract amendment.** Q01 today allows one net amount and excludes quantity and adjustment inputs. CC-S1 delivers `docs/contracts/extra-price-rules-v2.md` and new command versions `price-extra.v2` and `revise-extra.v2`. The v1 commands are not redefined: a completed v1 command still replays to its stored result; a new v1 submission is refused with `BASIS_REQUIRED`. Piece A3 reconciles the older "held" wording against this amendment.

**Ruling for made-up-data construction (planner, 28 November 2026).** The Q01 amendment in this section is adopted, and A3 takes it as settled; it does not wait for Q14 or Q15. It follows the repository's amendment rule: the contract, the plan text that cites it and the affected tests change in the same PR. The interface is final once that PR's contract text has passed Astra's code check.

**One shared price and revise implementation,** with the basis as a validated choice:

- **`server_sor`.** The surveyor gives a rate code and the **total claimed quantity**, in the same validated quantity type as work-order lines. The database takes the rate from the rate-list version bound to the job's work order and the tendered adjustment from its contract version, exactly as first-revision pricing does. Where the code matches an order line, it derives the excess over the instructed quantity and prices only the excess; a claimed quantity at or below the instructed quantity is refused (`ALREADY_ON_ORDER`). It stores code, rate-list version, unit, rate, adjustment, instructed, claimed and priced quantity. No route computes money.
- **`surveyor_quoted`.** The surveyor gives a net amount, a method (`dayworks`, `quotation`, `agreed_lump_sum`, `materials_plus`), a basis note of up to 500 characters, and optionally an evidence item, which must be verified evidence on the same job.

**Storage.** One basis row per binding. Preferred: extend `extra_pricing_basis` and its guard to accept later revisions and both kinds under `PriceExtra` and `ReviseExtra` receipts, and lift the first-revision-only rule on `extra_sor_revision`. If that cannot be done as a forward-only change, add one new append-only table keyed by binding and say so in the PR.

**Existing prices.** Show any existing recorded basis (first-revision server-priced extras already have one); show "basis not recorded" only where none exists. Nothing is back-filled or invented.

**Practice routes** call the same v2 commands; their JavaScript multiplication is removed. Capture is unchanged: an operative can still log with no code and no price.

**CC-S1 owns the HTTP adapters** for price and revise, under the existing contractor job routes.

### 4.2 Entitlement flags, the contract's inclusion rule, and a reasoned decision (F1)

**The contract's inclusion rule.** Each client contract version gains `rates_include_ancillaries` (`yes`, `no`, `unknown`; existing versions read as `unknown`) and an optional inclusion clause of up to 1,000 characters, typed by the contractor from its own contract. No published schedule text is bundled.

**Flags,** from a database function over data already held:

- `no_rate_code`: captured as free text.
- `manual_price`: basis is `surveyor_quoted`.
- `excess_over_order`: coverage is "excess".
- `ancillary_rule`: the contract's rule is `yes` or `unknown`, and the work order has at least one line. Missing inclusion information is never treated as evidence of entitlement.

Duplicate candidates are not an entitlement flag. They are shown in the context and in the work list as their own next action, under their own rules.

**The decision** is an append-only fact, recorded by someone holding the pricing grant for the job, on a priced revision:

- outcome: `additional`, `included_in_order`, `included_in_rate` or `unclear`;
- a reason code (`not_on_order`, `quantity_exceeds_order`, `different_location`, `separate_visit`, `ancillary_to_ordered_item`, `same_as_ordered_item`, `needs_client_instruction`);
- a rationale of up to 500 characters;
- **exactly what it was made against:** the pricing binding, the work-order revision, and the flags.

**Validity.** A decision counts for a request only if its binding is the request's binding and its work-order revision is the order's current revision. A new price revision or a new order revision needs a fresh decision; the screen may pre-fill the last one. Earlier decisions stay as history.

**Enforcement, on every approval path.** A flagged request with no valid `additional` decision:

- cannot receive a contractor step (`xa_approve`) or a client decision of approve (`xa_client_decide`): refused with `ENTITLEMENT_UNDECIDED`, alongside the existing `UNPRICED` refusal;
- is **not** auto-approved inside `xa_open_request`. The request opens and its contract-rule step is held.

**Continuation of a held automatic step.** A valid `additional` decision resumes only the current, still-pending request, under the existing transaction locks and state checks. It records only the held contract-rule step. Final approval follows only if no human step remains; a required client step stays pending. A withdrawn, rejected, superseded or duplicate request is never revived.

Submission is never blocked: an extra can be submitted before it is priced or decided. Existing authorised rejection and withdrawal paths remain available where their current state and step rules permit. A held contract-rule step has no human rejection slot; withdrawal is its way out.

`included_in_order`, `included_in_rate` and `unclear` never unblock approval. After an "included" decision the extra is withdrawn where it is `logged` or `awaiting_approval`, with `included_in_rate` added to the withdrawal reasons.

**After approval.** Once a request has an approved outcome, no entitlement decision can be recorded against its binding (`REQUEST_DECIDED`). Included work that was approved in error has no correction path before export today; that transition is new policy and belongs to A3. Duplicate linking applies only to genuine duplicates with a canonical extra and is not a remedy for included work. After export, the existing billing rejection, credit and reversal facts apply.

**Evidence in front of the approver.** When a request opens, the server stores an immutable list of the evidence items and hashes then current for the extra (origin evidence and any basis evidence), keyed by the request. The request hash is not changed.

**Entitlement context** is a read model shown wherever an extra is priced or approved: the order's lines, the extra's code, description, unit, quantities and coverage, the rate-list and contract versions, the contract's inclusion rule and clause, duplicate candidates, the flags, the decision with its reason code, and the request's evidence list.

**The client's projection is narrower.** Through the existing client routes only: order lines against claimed, the rate item, the inclusion rule, the decision's outcome and reason code, and that client's own earlier decisions on the extra. No internal rationale, basis note, fees, statements or other records.

**CC-S2 owns the HTTP adapters** for the entitlement decision and for contractor rejection with reasons. The client's reason and note go through the existing client routes.

### 4.3 Reasons on revisions and rejections (F2)

- `revise-extra.v2` also takes a reason (`response_to_rejection`, `quantity_corrected`, `rate_corrected`, `pricing_error`), an optional note, and the request it answers.
- Rejection takes one of `not_agreed`, `price_too_high`, `quantity_disputed`, `included_in_rate`, `already_on_order`, `insufficient_evidence`, `not_authorised_work`, and an optional note of up to 500 characters. The client still cannot give an amount.
- An **asked-against-approved** read gives, per extra: the first requested net, each later revision with its reason and the rejection it answered, pending amounts kept apart from approved ones, the final approved net, and the difference.

Later changes after approval are existing facts: billing rejections, credits and reversals.

### 4.4 Work list with owner and next action (F4)

A pure function gives each open extra exactly one state, owner role and next action. Every action offered is one the role can already perform.

| State (in order of precedence) | Owner role | Next action |
|---|---|---|
| Waiting for evidence | Operative or supervisor | Add the missing photo or confirmation |
| Waiting for pricing | Surveyor | Price it |
| Waiting for entitlement decision | Surveyor | Decide |
| Held (`unclear`) | Surveyor | Obtain instruction |
| Priced, not submitted | Whoever may submit | Submit |
| Duplicate resolution required | An eligible member who neither reported nor priced | Resolve |
| Waiting for contractor approval | The step's role | Approve or reject |
| Waiting for client approval | Client approver | Approve or reject |
| Rejected | Surveyor | Revise |
| Approved, not exported | Commercial manager | Export |
| Exported, not billed | Finance | Chase billing |
| Billed, not paid | Finance | Chase payment |
| Part paid | Finance | Chase the balance |

Definitions. "Waiting for entitlement decision" means a flagged, still-pending request, or a flagged priced item not yet submitted, with no decision valid for its current binding and order revision. A valid `unclear` decision maps to "Held". A valid "included" decision maps to the withdrawal action where withdrawal is permitted. A rejected item stays "Revise". An approved binding is never sent to an entitlement action.

A list read returns these with age, scoped by the caller's grants, filterable by state, order reference, rate code, client contract, team and date range. Contractor members only. It never searches or returns resident contact.

### 4.5 The claim record (F5)

One contractor-only read per extra returns everything in time order: order and revision, origin and evidence references, pricing basis (or "basis not recorded"), flags and decisions, each request with its evidence list, steps, outcome and reasons, duplicate facts, export line, invoice match, allocations, part payments, credits and reversals, fee contribution and statement reference. It is assembled from existing rows.

The invoice and payment part passes in full only with a real connection (parent piece D5). Export waits for A3's Q14 ruling.

## 5. Leaves

All leaves: made-up data only; activation gate for real use is Gate G1.

| Leaf | What | RED | Migration | Build needs | Full pass needs |
|---|---|---|---|---|---|
| CC-S1 | Pricing contract v2, basis on every price, server-priced rate codes, revision reason and answered request, practice routes moved to v2, price and revise HTTP adapters. Owns the shared command schemas and `extra-approval-chain-repository.ts`. | Yes (money) | One, reserved at dispatch, first in order | None | None |
| CC-S2 | Contract inclusion rule, flags, decision fact with exact binding, guard on all three approval paths with held automatic approval and its continuation, request evidence list, wider rejection codes and note, `included_in_rate` withdrawal reason, decision and rejection HTTP adapters. | Yes (approval authority) | One, reserved at dispatch, second in order | CC-S1 merged or stacked on its branch | None |
| CC-I1 | Rate-list import v2 with optional per-item "includes" text, shown in the entitlement context. Parent F1 stays open until this passes. | No | One, reserved at dispatch | None | None |
| CC-R1 | Four read models and their contractor routes (entitlement context, asked against approved, work list, claim record), plus the narrow client projection on the existing client routes. Read-only. | Yes (permission-scoped reads) | None expected; provisional until grants are inspected | None for existing rows | CC-S1, CC-S2; D5 for the real invoice and payment chain |
| CC-U1a | Pricing, entitlement and approval forms, including the contract inclusion rule in admin. | Yes (money and approval submissions) | None | PR #902 landed and A2's chosen screen route; CC-S1 and CC-S2 adapters; CC-R1 | — |
| CC-U1b | Work list and claim history screens. | No | None | PR #902 landed and A2's route; CC-R1 | CC-S1, CC-S2 |
| CC-X1 | Contractor-side export of the claim record. | Yes | None expected | A3's Q14 ruling; CC-R1 | D5 |

**Order.** CC-S1 first, then CC-S2 on top of it. CC-R1 and CC-I1 can start alongside CC-S1. The screens wait for PR #902.

## 6. Tests each leaf owns

**CC-S1** (real database)
- First manual pricing; late pricing of a submitted, unpriced extra; revision of an existing rate-code-priced extra.
- Rate-code prices with a tendered adjustment equal the database function, including the worked example (£100 at −35/1000 gives £96.50), at the bounds, and with fractional and excess quantities. Repricing never bills the instructed quantity again.
- A price or revision without a basis is refused. Basis evidence from another job is refused.
- A completed v1 command replays to its stored result after the upgrade; the same command id with a changed basis or evidence is refused.
- A legacy server-priced extra shows its recorded basis; a legacy manually priced one reads "basis not recorded".
- A revision records its reason and the request it answers; the earlier request, outcome and price are unchanged.
- The Northside journeys (ENT-11a and ENT-11b specs) still pass, with no money computed outside the database.

**CC-S2** (real database)
- Each flag is raised by its own condition and by nothing else.
- A flagged extra cannot be approved by a contractor step, by the client, or automatically by a rules-only contract, until a valid `additional` decision exists. Recording that decision completes a held automatic approval. An unflagged extra is unaffected.
- A new price revision with the same flags needs a fresh decision. A new order revision needs a fresh decision.
- `included_in_order`, `included_in_rate` and `unclear` never unblock approval. Rejection and withdrawal still work while held.
- No decision can be recorded once the request is approved.
- A decision does not dismiss a duplicate candidate and does not unblock export.
- A decision changes nothing in origin, fee eligibility, export or billing.
- An authorised identical replay of a decision returns the stored result with no second decision or approval. Reuse of the command with a changed payload is refused. A member who has lost the pricing grant, another company and another contract are refused.
- Held automatic step: a rules-only contract completes on the decision; a rules-plus-client contract records the rule step and leaves the client step pending; a withdrawal that wins the race is not revived.
- The client can give a reason code and note and cannot give an amount.
- Each request's evidence list matches the evidence current when it opened and never changes.

**CC-I1**
- A v2 import with and without "includes" text; a v1 import still works; the text appears in the context for that rate-list version only.

**CC-R1**
- Acceptance families 1, 2 and 3 of the parent plan read end to end: included work held; an unknown rate priced on a recorded basis; a £500 request rejected as `price_too_high`, revised to £300 as `response_to_rejection` and approved, with both figures and both reasons.
- Old and unpriced records; pending against approved amounts; credits and reversals; part-payment balances.
- Every work-list state and transition, with one state per open extra and the stated precedence, including: `unclear` reads as Held, an "included" decision reads as withdraw where permitted, a rejected item reads as Revise, and an approved binding never reads as an entitlement action.
- Wrong company, contract or team is refused on every read.
- A client user cannot obtain the claim record, fees, statements, the work list, another client's records, the internal rationale or the basis note through any of these routes.

**CC-U1a** (browser, phone and desktop width)
- Rejection, then revision, then a fresh approval. Late pricing. An entitlement hold and its release.
- A stale tab, a retry after an uncertain response, and loss of sign-in or access never show success and never lose entered work.
- Both supported client entry points.
- WCAG 2.2 AA on the changed screens.

**CC-U1b**
- The three families are followable on screen; WCAG 2.2 AA on the new screens.

**CC-X1**
- Format, permitted contractor roles and evidence treatment are fixed in A3's ruling before building.
- An exported claim is readable outside the service and matches the revisions, amounts, credits and reversals on screen; missing optional history is shown as missing.
- Revoked or out-of-scope access is refused; resident data is absent; client history export is still refused.

## 7. Later, not in this plan

- Binding the approved evidence into the request hash itself.
- An "un-approve before export" transition (A3).
- Closing a rejected extra without revising it (A3).
- A per-contract switch to hold manual prices.
