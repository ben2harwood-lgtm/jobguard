# Extra entitlement v1 (is it really extra?)

EP-CC-S2a, Enterprise R1 workstream F1 (commercial controls), from `ENTERPRISE-R1-F-COMMERCIAL-CONTROLS.md` §4.2, revision 3 (Astra: READY WITH CHANGES, applied). It adds one command, `decide-extra-entitlement.v1`, an optional inclusion rule on the contract document, and a guard on every approval path. It does not redefine [extra-price-rules-v2.md](extra-price-rules-v2.md) or the approval chain in [extra-approval-chain-v1.md](extra-approval-chain-v1.md): an approval still binds to the exact request, revision hash, net and step. Made-up data only. Real use waits on Gate G1, and nothing here opens a gate.

CC-S2b (the request's evidence list, wider rejection codes and the rejection note) follows as section 9, migration 0788.

## 1. The contract's inclusion rule

A client contract version may say whether its rates include ancillary work. The contractor types it from its own contract through the existing `contract.revise` command, as an optional key of the `client-contract.v1` document:

```json
"inclusionRule": { "ratesIncludeAncillaries": "yes" | "no" | "unknown", "clause": "1 to 1,000 characters, optional" }
```

A version without the key, including every version that existed before migration 0787, reads as `unknown`. No published schedule text is bundled. The contract version stays immutable: a change is a new version.

## 2. Flags

The database works out the flags for one priced binding of an extra, from rows it already holds (`app.xa_entitlement_flags`):

| Flag | Raised when |
|---|---|
| `no_rate_code` | The extra was captured as free text (no rate code at capture). |
| `manual_price` | The binding is a surveyor's price whose basis is not a v2 `server_sor` basis: a `surveyor_quoted` basis, or a v1 price that recorded no basis. |
| `excess_over_order` | The binding's coverage is `excess` (its v2 basis, or the capture-time rate-code price). |
| `ancillary_rule` | The job's contract version says `yes` or `unknown`, **and** the work order's current revision has at least one line. |
| `order_revised` | The binding's price (its v2 basis, or the capture-time rate-code price) was worked out against a work-order revision that is no longer current. A later import may now instruct the same work, so an undecided binding needs a decision against the current order. |

Missing inclusion information is never treated as evidence of entitlement. Duplicate candidates are not a flag: they keep their own control (the duplicate disposition), shown beside the flags.

## 3. The decision

`{ version: "decide-extra-entitlement.v1", commandId, jobId, extraId, bindingId, workOrderRevisionId, expectedDecisionNumber, outcome, reasonCode, rationale }`

| Field | Values |
|---|---|
| `workOrderRevisionId` | The work-order revision the surveyor's screen showed. |
| `expectedDecisionNumber` | The number of the extra's latest decision the screen showed, 0 for none. Any other latest number (someone decided since) is `STALE_REVISION`, so an old draft never overturns a newer decision. Decisions of one extra are serialised by the job lock. |
| `outcome` | `additional`, `included_in_order`, `included_in_rate`, `unclear` |
| `reasonCode` | `not_on_order`, `quantity_exceeds_order`, `different_location`, `separate_visit`, `ancillary_to_ordered_item`, `same_as_ordered_item`, `needs_client_instruction` |
| `rationale` | 1 to 500 characters, not blank. It is stored in the tenant table only; the audit event carries its SHA-256. |

- **Who.** A member holding the pricing grant for the job (a covered surveyor, `extra.price`). Anyone else is `PERMISSION_DENIED`.
- **What it is made against.** The server records the exact binding, the work order and its **current** revision, the contract version and the flags it saw. The command names the order revision on screen: if the order's current revision is any other (an import since the screen loaded), the answer is `STALE_REVISION` and nothing is written. The current revision is read under a lock that an import waits on. The decision is append-only: a new decision is a new row, and earlier ones stay as history.
- **Which binding.** Only the extra's current (latest) binding. An older binding is `STALE_REVISION`; an unknown one is `NOT_FOUND`. An extra must be priced first. A capture-time rate-code price gets its binding when it is submitted, so it is decided after submission.
- **When.** While the extra is `logged` or `awaiting_approval`. Once any request on that binding is approved, the answer is `REQUEST_DECIDED`. Any other state is `INVALID_TRANSITION`.
- **Replay.** The same command with the same body replays the stored answer and writes nothing. The same command id with any changed field (the rationale and the order revision included) is `COMMAND_CONFLICT`. A first run completes only when the stored decision is the claimed one: the same extra, binding, order revision, outcome, reason code and rationale hash.

### Validity

A decision counts for a request only while:

1. its binding is the request's binding, and
2. its work-order revision is still the order's current revision.

A binding whose decisions are all stale (made against an older order revision) stays held whatever its flags: a surveyor must reconsider and record a fresh decision. A new price revision is a new binding, judged by its own flags and decisions, with one carry-over: while the new binding has no decision of its own, the latest decision on the nearest earlier binding that has one still counts against it. So an `included_*` or `unclear` hold survives a reprice (even one that clears every flag, or falls in a rules-only band) until a surveyor records a fresh decision on the new binding. An earlier `additional` is never carried over.

One case no decision clears: a rate-code price (capture-time or v2) worked out against an older order revision whose amount would now be different. Each price is measured again by its own rule. A capture-time price against one order line is measured against that line only, and must be priced again if that line is no longer on the order under the same code (even if an identical line replaced it). Every other rate-code price is measured against every current line with the code, as `xa_price_v2` prices. A different unit for the code in the current rate list always needs pricing again, even at an equal net. Approving such a binding on `additional` would approve the old amount, so it stays held, and an `additional` decision on it records no held rule step. A revision that leaves the amount unchanged (a due-date-only import) needs only a fresh decision. In this version the held extra leaves the queue by withdrawal, or by rejection and a revised price. Correcting a held pending price directly is a follow-up (it was split out of EP-CC-S2a). The check fails closed: a cancelled current order, a current revision or rate item it cannot read (the client path reads them through link-scoped policies), an amount out of range (tested exactly, half-even), or nothing left to bill all count as "must be priced again".

A new price revision, or a new order revision, needs a fresh decision. A screen may pre-fill the last one, but the server never carries it over. The Northside practice approvals screen gives the surveyor this step. Only the surveyor's list carries the binding, order revision and recorded outcome. A draft is tied to the binding, order revision and latest decision shown when it was begun: if a reload brings a newer one, the draft is not sent and the surveyor starts again. A draft keeps one command id, so a retry after an uncertain answer replays the saved decision; an edit or a definite refusal starts a new command.

## 4. The guard on every approval path

A request whose binding has a valid decision other than `additional`, has decisions but none still valid, or is flagged and has never been decided:

- cannot receive a contractor step (`approve-extra-step.v1`) or a client approval (`decide-client-approval.v1`): both are refused `ENTITLEMENT_UNDECIDED`, after the existing checks (so an unpriced request is still `UNPRICED`);
- is **not** approved automatically by a rules-only contract. The request opens, and its contract-rule step is held (the submit or price answer carries `entitlementHeld: true`).

The guard is enforced by triggers on the step-fact and outcome tables, so it covers every writer, not only these commands. It fails closed: where a writer cannot see a row the flags read (for example the client's approval, which runs without a request binding), that row reads as flagged or undecided. The client path can read the decisions of its issued extra. `included_in_order`, `included_in_rate` and `unclear` never unblock approval, and a current one blocks it even when the binding has no flag. A binding with no flag and no decision is approved under the rules exactly as before.

The client's approval reads what the contractor's guard reads: the client path can see the issued extra's decisions and recorded pricing basis, and the contract version its job's order points to (read policies scoped to that one link, like the other customer reads). A hold on the client path answers the client `409 ENTITLEMENT_UNDECIDED`, not an outage.

Submission is never blocked: an extra can be submitted before it is priced or decided. Rejection and withdrawal stay available while a request is held, under their existing state and step rules. A held contract-rule step has no human rejection slot, so withdrawal is its way out.

### Continuation of a held rule step

An `additional` decision, in the same transaction, resumes only the extra's current request, and only if:

- it is on the decided binding, priced and still undecided;
- its first step is the contract rule; and
- that step has no fact yet.

It then records the rule step. When no other step remains, it records the approved outcome. A required client step stays pending for the client. A withdrawn, rejected, superseded or duplicate request is never revived. The answer says `ruleStepRecorded` and the resulting `state`.

## 5. After an "included" decision

After `included_in_order` or `included_in_rate`, the extra is withdrawn where it is `logged` or `awaiting_approval`. `withdraw-extra.v1` gains the reason `included_in_rate`; `already_on_order` already covers work on the order.

## 6. What does not change

- An entitlement decision never changes origin, fee eligibility, export or billing, and never makes an extra site-originated or fee-bearing.
- It never dismisses a duplicate candidate and never unblocks export.
- The T and Y thresholds, the contract version fixed per request, equality behaviour and unpriced handling are unchanged. Entitlement is neither permission to proceed nor a reading of T or Y.
- The client never submits an amount. The client's view of the decision is the client projection of the commercial reads: `decision` is `{ status: "recorded", outcome, reasonCode }` for the valid decision (never the rationale), else `{ status: "none" }`.

## 7. HTTP

`POST /api/contractor/jobs/{jobId}/site-extras/{extraId}/entitlement` with the body above minus `jobId` and `extraId`, which come only from the path. The session names the actor. Refusals return `{ version: "extra-pricing-error.v1", code }`: 401 unauthenticated; 403 refused; 404 missing; 422 malformed; 409 for state conflicts (`STALE_REVISION`, `INVALID_TRANSITION`, `REQUEST_DECIDED`, `ENTITLEMENT_UNDECIDED`); and 503 for anything unexpected, with no database text.

## 8. Storage

Migration `0787_extra_entitlement_decision.sql`: table `app.extra_entitlement_decision` (tenant row-level security, forced, runtime SELECT only, immutable), the writer `app.xa_decide_entitlement` (SECURITY DEFINER, LP-6d prefix, runtime EXECUTE only), and the ungranted routines `app.xa_entitlement_flags`, `app.xa_entitlement_valid_outcome`, `app.xa_entitlement_blocked` and the guard trigger. Forward fix only.

## 9. Evidence and rejection reasons (EP-CC-S2b, migration 0788)

From `ENTERPRISE-R1-F-COMMERCIAL-CONTROLS.md` §4.2 ("Evidence in front of the approver") and §4.3 (reasons on rejections).

### The request's evidence list

When a request opens, the database stores, keyed by the request, the evidence then current for the extra: the origin photo, the resident confirmation and the price's basis evidence (in that order), each with its evidence object's sha256. Evidence with an invalidation is not current and is left out. A header row counts the items, so a request opened before 0788 reads `{"status":"not_recorded"}` and one opened after with nothing current reads `{"status":"recorded","items":[]}`. The request hash does not change. The list is written in the same transaction by a trigger on the request table, so every path that opens a request records one, and nothing can change or delete it afterwards.

Each read item also carries `invalidated`: `null`, or `{ reasonCode, invalidatedAt }` when the evidence object was invalidated after the request recorded it (`app.evidence_invalidation`). The recorded id and hash stay as they were; the approver sees that the item is no longer current. Both the approver's list (`extra-request-evidence.v1`) and the entitlement context's `requestEvidence` read it.

`GET /api/contractor/jobs/{job}/site-extras/{extra}/evidence` (contractor session; supervisor, surveyor or commercial manager with `job.read` on the job) returns `extra-request-evidence.v1`: every request of the extra in order, each with its list and, for a rejected request, the rejection's reason code and note (`null` without one). The entitlement-context read takes the list in the read wiring piece (#1152).

### Rejection reasons and the note

A v2 rejection names exactly one of `not_agreed`, `price_too_high`, `quantity_disputed`, `included_in_rate`, `already_on_order`, `insufficient_evidence` or `not_authorised_work`, and may add a note of 1 to 500 characters that is not only spaces. The reason stays on the outcome row as before. The note is its own immutable row, bound by foreign key to the exact rejected outcome (request, command, kind and reason). Nobody can give an amount on a rejection.

- **Contractor:** `POST /api/contractor/jobs/{job}/site-extras/{extra}/reject` with `reject-extra.v2` (`commandId`, `requestId`, `stepIndex`, `revisionHash`, `netPence`, `reasonCode`, optional `note`). The step, grant, self-approval, separation and stale-request rules are exactly those of the v1 rejection, because `app.xa_reject_v2` calls the same checked routine. A request of another extra is `NOT_FOUND`. The receipt content carries the note (`null` without one), so an identical retry replays and the same command id with a different note is refused.
- **Client link:** `decide-client-approval.v2` takes `reasonCode` and an optional `note` on a rejection and refuses either on an approval.
- **Customer session:** the existing `decide` action takes optional `reasonCode` and `note` on a rejection only. Without either key the input, the stored command content and the recorded reason (`not_agreed`) are exactly as before.

`reject-extra.v1` and `decide-client-approval.v1` are unchanged. A completed command of either version replays to its stored result.

### Storage

`app.extra_request_evidence_list`, `app.extra_request_evidence` and `app.extra_rejection_note`: append-only and immutable, forced tenant RLS bound by `app.lp11_policy_tenant()`, runtime SELECT only. A customer session's note is written under one INSERT policy scoped by `app.lp11_extra_customer_tenant` to the request and command being run. The trigger function, the note writer and the reason check are ungranted.


## 10. Correcting a held price (#1158, migration 0790)

A rate-code price worked out against an older order revision is held when pricing the same claim against the **current** order would come out different (`app.xa_entitlement_needs_reprice`; the reads show `needsReprice: true` and the next action `waiting_for_pricing`). No decision can release the old amount. Before 0790 such a price left only by withdrawal, or by a rejection and a revised price; a rules-only held request had no step to reject.

`correct-held-extra.v1` prices the extra again:

```
{ version: "correct-held-extra.v1", commandId, jobId, extraId, answersRequestId, workOrderRevisionId, basis, reason, reasonNote? }
```

- **Who:** a covered surveyor (`extra.price` on the job), the same as pricing.
- **What it answers:** the extra's **latest** request, named by `answersRequestId`. Any other request id is `STALE_REVISION`. The request's binding must be the extra's current one and must need repricing; anything else is `INVALID_TRANSITION` (an unheld price is revised with `revise-extra.v2` or withdrawn).
  - A **pending** request (reasons `quantity_corrected`, `rate_corrected` or `pricing_error`) is superseded: its open Decision is dismissed, its unused client links are closed (kind `replaced`) and their pending or retryable sends cancelled. The result names `supersededRequestId` and `closedLinkIds`.
  - A **rejected** request may also be answered with `response_to_rejection`.
- **Against what:** `workOrderRevisionId` is the order revision on screen. If an import moved the order since, the command is `STALE_REVISION`; the check takes a share lock on the order's current pointer, so an import cannot move it before the transaction ends.
- **The basis** is the v2 basis (`server_sor` or `surveyor_quoted`). The net may stay the same: the old price must be made again even when the total does not change (another unit, line or order).
- **Measurement:** a price measured against one order line (a capture-time excess claim against a named line, or an earlier correction of one) is measured against that same line again while the current order still has it under the same code. The line is recorded in `app.extra_price_measurement`. Otherwise the price is measured against every current line with the code, exactly as `price-extra.v2` prices. Every price made before 0790 keeps reading that way. The pricing-basis guard and the reprice check read the same row, so the reads, the guard and the writer cannot disagree.
- **Receipt:** command type `ReviseExtra`. An identical retry replays its stored result; the same command id with another body is `COMMAND_CONFLICT`. The basis row is written with `command_version` `revise-extra.v2` and `answers_request_id` set, so evidence packs and the basis read show it like any revision. Audit event `contractor.extra.price_corrected`.
- **After:** the new request opens with its own evidence list and starts at the first step. It is decided and approved on its own.

`POST /api/contractor/jobs/{job}/site-extras/{extra}/correct` with the body minus `jobId` and `extraId`, which come only from the path. Status mapping as in section 7. The practice approvals screen (`/approvals/extras`) offers it to a covered surveyor when the extra's latest price needs repricing (`needsReprice` on the surveyor's row of `northsideExtras`) and its request is pending or rejected: rate card item, quantity measured (v2 decimal text, so a 10.5 m claim is corrected without rounding) and reason, starting from the claimed code when the rate list still has it (otherwise nothing is chosen) and always with a fresh quantity, because the order may now measure the code in another unit (the earlier claim is shown beside it; a rejected request also shows the current order lines). Beside the quantity the screen says which lines the measure is for, from `measuredLine` on the surveyor's row (the current line the latest price is measured against, or null): that one line and its instructed quantity, or every line with the chosen code and their instructed quantities, or that the code is not on the order, posted to `POST /api/northside/extras/{extra}/correct` with the request and order revision on screen. The revise control is not offered for such a price, because `revise-extra.v2` refuses an unchanged net; an approved held price keeps the revise control, because the correction refuses an approved request. The draft is bound to the request and order revision on screen when it was begun: a reload that brings a newer one (a `STALE_REVISION` answer reloads the list) holds the draft with a notice until the surveyor starts again; an `INVALID_TRANSITION` answer (the hold cleared meanwhile) also reloads, so the control goes away. A rejected extra since marked a duplicate or withdrawn offers neither correction nor revision. One command id is kept per draft, so a retry after an uncertain answer replays the saved correction; an edit, a definite refusal or a success starts a new one. Withdrawal names the request on screen (`requestId` on `withdraw-extra.v1`, null for a logged extra; migration 0791): when the extra has a newer request, such as a correction made in another tab, nothing is withdrawn and the answer is `STALE_REVISION`, which reloads the list.

Storage: `app.extra_price_measurement` (append-only, immutable, forced tenant RLS, runtime SELECT only; the customer approval routine reads it through one LP-11 scoped SELECT policy) and the writer `app.xa_correct_held_price` (SECURITY DEFINER, LP-6d prefix, owned by `jobguard_migration`, runtime EXECUTE only). `app.ent3c_pricing_basis_guard` and `app.xa_entitlement_needs_reprice` are replaced with the same signature, owner and grants. `app.xa_price_v2` is unchanged. Forward fix only.
