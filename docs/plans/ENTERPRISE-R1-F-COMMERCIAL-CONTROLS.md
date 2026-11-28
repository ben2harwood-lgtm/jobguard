# Enterprise R1: specific build plan for the commercial controls (F1, F2, F3, F4, F5)

28 November 2026. Written by Claude Fable for checking by Astra, then building by Claude Code on Opus 5.5. Parent plan: `docs/plans/ENTERPRISE-R1-PLAN.md` (branch `enterprise/r1-plan`), workstream F. Facts were read from `origin/main` `daaa927c`.

**Status: draft for Astra's check. No builder starts on it until that check is back.**

## 1. What these pieces are for

An extra must never become money owed just because work happened. Someone with authority has to be able to see what was ordered, decide the work is genuinely additional, price it on a recorded basis, and leave a trail anyone can follow from the order to the payment.

## 2. What exists and what is missing (verified on main)

| Piece | Exists | Missing |
|---|---|---|
| F1 Is it really extra? | Order check before logging (`orderCheckV1`: new / more than ordered / already on order), repeated in the database at pricing. Rate basis stored for server-priced extras (`extra_sor_revision`). Contract and rule versions frozen per request. Duplicate candidates between extras. | Approvers see none of it: no order line, quantities, rate item, coverage or versions on the supervisor, client or customer screens. No flag for doubtful cases. No recorded, reasoned decision. `sor_item` has no "what this rate includes" text. |
| F2 Asked against approved | Immutable revisions, bindings, requests, step facts and outcomes. An approver can only approve or reject the exact amount. A new amount arrives only as a surveyor's revision and a fresh request. A stale request is refused. | No reason recorded for a revision and no link to the rejection it answers. Rejection reasons are one code (`not_agreed`) in practice. No read of the history; screens show only the latest request. |
| F3 No rate code | Free-text capture with no code stays unpriced. A surveyor can set any positive net. Unpriced counts as above every threshold. `extra_pricing_basis` has `surveyor_quoted` and `unpriced` values. | Nothing ever writes those two values. A manual price has no saved basis. The Northside price and revise routes multiply rate by quantity in JavaScript, ignore the tendered adjustment, and discard the chosen code and quantity. Pricing, revising and rejecting are callable only through the Northside practice routes. |
| F4 Owner and next action | Approval queue for pending steps, filtered by role. Billing reconciliation per export line. | Nothing is queued while an extra waits for evidence, pricing or an entitlement decision. No next action. |
| F5 Claim record | The whole chain is linked by keys, from origin to fee contribution. A per-extra event log. Evidence packs and a bundle check. | No per-extra history read or screen. No search over extras. No export: packs are held, bundle bytes are not exposed, and the Q14 ruling refuses client history export. |

## 3. Rules these pieces must not break

- An approval or rejection binds to the exact request, revision hash, net amount and step. No path approves a changed amount.
- Revisions, bindings, requests, step facts, outcomes, links, dispositions and events are append-only.
- Origin is written once by the server. Nothing here reads, writes or influences it. An entitlement decision never makes an extra site-originated or fee-bearing.
- Money is whole pence from 1 to 1,000,000,000,000, computed in the database with exact arithmetic. There is no zero price. Unknown stays unknown.
- The client never submits an amount.
- Surveyors price and revise. No self-approval. Submission is always explicit.
- Resident contact stays out of lists, searches, exports, logs and audit payloads.
- Free text entered here is stored in tenant tables under row-level security. Audit payloads carry its hash, never the text.
- The contract version is fixed per request and never replaced by a newer one.
- Q14 (exports and loss of authority) and Q15 stay as ruled until piece A3 changes them.

## 4. Design

### 4.1 A pricing basis on every price (F3)

`PriceExtra` and `ReviseExtra` take a basis and refuse without one (`BASIS_REQUIRED`).

- **`server_sor`:** the surveyor gives a rate code and a quantity. The database computes the net with the existing `app.sor_line_net_pence`, including the tendered adjustment, and stores code, rate-list version, unit, rate, adjustment and quantity. No route computes money.
- **`surveyor_quoted`:** the surveyor gives a net amount, a method (`dayworks`, `quotation`, `agreed_lump_sum`, `materials_plus`), a basis note of up to 500 characters, and optionally an evidence item such as a quotation.

Every binding gets an `extra_pricing_basis` row. The practice routes are changed to call the same commands; their JavaScript multiplication is removed. An operative can still capture with no code and no price; nothing about capture changes.

### 4.2 Entitlement flags and a reasoned decision (F1)

A database function returns flags for an extra from data already held:

- `no_rate_code`: captured as free text.
- `manual_price`: basis is `surveyor_quoted`.
- `excess_over_order`: coverage is "excess".
- `duplicate_candidate`: currently in a candidate group.

A flagged extra needs an **entitlement decision** before any approval step can be recorded. Approving without one is refused (`ENTITLEMENT_UNDECIDED`), in the same place and manner as the existing `UNPRICED` refusal. An unflagged extra needs no extra step: its approvers decide with the context in front of them.

The decision is an append-only fact recorded by someone holding the pricing grant for the job, who is not then counted as an approver of that request:

- outcome: `additional`, `included_in_order`, `included_in_rate` or `unclear`;
- a reason code (`not_on_order`, `quantity_exceeds_order`, `different_location`, `separate_visit`, `ancillary_to_ordered_item`, `same_as_ordered_item`, `needs_client_instruction`);
- a rationale of up to 500 characters;
- the flags and the order revision it was made against.

Only `additional` unblocks approval. `included_in_order` and `included_in_rate` leave the extra to be withdrawn, with `included_in_rate` added to the withdrawal reasons. `unclear` holds it. A later decision supersedes an earlier one; nothing is erased. New flags appearing after a decision (for example a new duplicate candidate) require a new decision.

**Entitlement context** is a read model shown wherever an extra is priced or approved: the order's lines (code, description, unit, quantity), the extra's code, description, unit, quantity and coverage, instructed against claimed quantity, the rate-list and contract versions, duplicate candidates, the flags, and the decision with its reason code. The client approver sees the same, without the internal rationale.

**Not in this plan:** "what this rate includes" text per rate item. `sor_item` has no such field and the published schedules are licensed content, so it has to arrive through the contractor's own import. It is listed in section 8 as a follow-on.

### 4.3 Reasons on revisions and rejections (F2)

- `ReviseExtra` takes a reason (`response_to_rejection`, `quantity_corrected`, `rate_corrected`, `pricing_error`), an optional note, and the request it answers.
- Rejection, by the contractor's approvers or the client, takes one of a wider set of codes (`not_agreed`, `price_too_high`, `quantity_disputed`, `included_in_rate`, `already_on_order`, `insufficient_evidence`, `not_authorised_work`) and an optional note of up to 500 characters. The client still cannot give an amount.
- An **asked-against-approved** read gives, per extra: the first requested net, each later revision with its reason and the rejection it answered, the final approved net, and the difference.

Later changes after approval are already facts: billing rejections, credits and reversals. No new dispute table.

### 4.4 Work list with owner and next action (F4)

A pure function gives each open extra a state, an owner role and a next action:

| State | Owner role | Next action |
|---|---|---|
| Waiting for evidence | Operative or supervisor | Add the missing photo or confirmation |
| Waiting for pricing | Surveyor | Price it |
| Waiting for entitlement decision | Surveyor | Decide |
| Waiting for contractor approval | The step's role | Approve or reject |
| Waiting for client approval | Client approver | Approve or reject |
| Approved, not exported | Commercial manager | Export |
| Exported, not billed | Finance | Chase billing |
| Billed, not paid | Finance | Chase payment |
| Rejected, awaiting revision or withdrawal | Surveyor | Revise or withdraw |
| Held (`unclear`) | Surveyor | Obtain instruction |

A list read returns these with age, scoped by the caller's grants, filterable by state, order reference, rate code, client contract, team and date range. It never searches or returns resident contact.

### 4.5 The claim record (F5)

One read per extra returns everything in time order: order and revision, origin and evidence references, pricing basis, entitlement flags and decisions, each request with its steps, outcome and reasons, duplicate facts, export line, invoice match, allocations, credits and reversals, fee contribution and statement reference. It is assembled from existing rows; it stores nothing new.

**Export waits.** A contractor-side export of this record depends on piece A3 settling Q14. Until then the record is read on screen only.

## 5. Leaves

| Leaf | What | RED | Migration | Build needs | Full pass needs |
|---|---|---|---|---|---|
| CC-S1 | Pricing basis on every price; server computes rate-code prices; revision reason and answered request; practice routes call the same commands. Touches the price and revise routine. | Yes (money) | One, number reserved at dispatch | None | None |
| CC-S2 | Entitlement flags function, decision fact, `ENTITLEMENT_UNDECIDED` guard on approval, wider rejection codes and note, `included_in_rate` withdrawal reason. Touches the approve, client-decide, reject and withdraw routines. | Yes (approval authority) | One, number reserved at dispatch | None | CC-S1 for the `manual_price` flag |
| CC-R1 | Read models and their routes: entitlement context, asked against approved, work list, claim record. Read-only. | Yes (permission-scoped reads) | None expected | None for existing rows | CC-S1 and CC-S2 for the new facts |
| CC-U1 | Screens: context panel and decision on pricing and approval; basis form; history; work list; claim record. | No | None | DUI-5 (PR #902) landed, because it changes the same two components; CC-R1 | CC-S1, CC-S2 |
| CC-X1 | Contractor-side export of the claim record. | Yes | None expected | A3's Q14 ruling; CC-R1 | — |

CC-S1 and CC-S2 change different routines and can be built side by side. CC-R1 can start at once on existing rows and add the new facts as they land. CC-U1 must not start before PR #902 lands.

## 6. Tests each leaf owns

**CC-S1**
- A price or revision without a basis is refused.
- A rate-code price equals `app.sor_line_net_pence` for adjusted contracts, including the plan's worked example (£100 at −35/1000 gives £96.50).
- A manual price stores method, note and optional evidence; the note's text is absent from audit payloads.
- A revision records its reason and the request it answers; the earlier request, outcome and price are unchanged.
- The Northside journeys (ENT-11a and ENT-11b specs) still pass, with no money computed outside the database.
- Replay of the same command with a different payload is refused.

**CC-S2**
- Each flag is raised by its own condition and by nothing else.
- A flagged extra cannot receive a contractor or client approval until an `additional` decision exists; an unflagged extra is unaffected.
- `included_in_order`, `included_in_rate` and `unclear` never unblock approval.
- The decider cannot approve the same request; self-approval rules are unchanged.
- A new flag after a decision blocks approval again.
- A decision changes nothing in origin, fee eligibility, export or billing.
- Another company, another contract and a member without the pricing grant are refused.
- The client can give a reason code and note and cannot give an amount.

**CC-R1**
- Acceptance families 1, 2 and 3 of the parent plan are readable end to end: included work held; unknown rate priced on a recorded basis; a £500 request rejected as `price_too_high`, revised to £300 as `response_to_rejection`, and approved, with both figures and both reasons returned.
- Every read is refused for the wrong company, contract or team.
- No read returns resident contact or the internal rationale to the client approver.
- The work list gives exactly one state, owner role and next action per open extra.

**CC-U1**
- The same three families pass in the browser at phone and desktop width.
- WCAG 2.2 AA checks pass on the changed screens.

## 7. Questions for the checker

1. Is requiring an entitlement decision only for flagged extras the right line, or should every priced extra carry one?
2. Is the approval-time guard the right place, given a free-text extra is submitted before it is priced?
3. Should the person who decides entitlement be barred from approving the same request, as written, or is that stricter than the existing separation rules need?
4. Does any existing contract or test forbid adding a basis requirement to `PriceExtra` and `ReviseExtra`?
5. Are two migrations side by side safe, given both sets of routines were last replaced in the 0749 to 0759 range?
6. Is anything here in conflict with `extra-authority-loss-v1.md` or the held T/Y threshold composition?
7. Should CC-R1's routes sit under the existing contractor job routes, or do production pricing and approval routes belong to piece A3?

## 8. Later, not in this plan

- "What this rate includes" text per rate item, through a new version of the rate-list import.
- Binding the approved evidence into the request hash.
- A per-contract switch to hold manual prices outside a pilot.
