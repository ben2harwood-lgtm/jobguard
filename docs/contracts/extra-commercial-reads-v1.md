# Extra commercial reads v1 (EP-CC-R1, 28 November 2026)

These reads are RED and read-only. They are scoped by the caller's permissions and work in synthetic practice only (`JOBGUARD_ENV=synthetic_demo`). They write no rows, send nothing and invent nothing.

Every field whose source rows do not exist on main yet is returned as `{"status":"not_recorded","source":"CC-S1"|"CC-S2"|"D5"}`. It is never left out, defaulted or guessed. A field the caller's role may not see is returned as `{"status":"not_disclosed_to_role"}`. That marker is different from `not_recorded`, because the row may exist.

**Release gates.** Gate G1 stays closed. Only made-up data is used. A full pass needs CC-S1 and D5 (CC-S2 is read since CC-S2c, except the client projection's inclusion rule). See "Full-pass dependencies" below.

**Code locations:**

| Part | File |
|---|---|
| Schemas, work-state machine, role matrix, typed errors | `packages/core/src/extra-commercial-reads.ts` |
| Repository | `packages/db/src/extra-commercial-reads-repository.ts` (`ExtraCommercialReadRepository`) |
| Database (definer read routines and two customer-scoped read policies) | `packages/db/migrations/0786_extra_commercial_reads.sql`; `cr_read_scope` replaced by `0818_extra_work_list_owner_read.sql` |
| Web routes | `apps/web/app/api/contractor/...` (see the table below) |
| Client projection | `apps/api/src/auth/extra-customer.ts`, action `entitlement` |

## Who can read what

All four contractor reads need a contractor practice session: the `jg_session` cookie, resolved through the existing `app.contractor_session`.

The authority comes from `app.cr_read_scope(session)`, which is the only place job coverage is decided. It works like this:

- The actor is always the session's active membership. No request field can name a tenant, an actor, a role or a team.
- The role must be one of `supervisor`, `surveyor`, `commercial_manager`, `finance` or `owner`. Every other role (`operative`, `read_only`, `client_approver`, `admin` and others) gets `PERMISSION_DENIED`.
- For supervisor, surveyor and commercial manager, a job is covered only if `app.xa_covers(actor, [role], job, 'job.read')` is satisfied by a current, unrevoked grant. Grants can be scoped to the tenant, region, branch or team.
- `finance` holds the existing tenant-wide finance grant. It covers every synthetic contractor work-order job in the tenant. The same check (`app.mon8_retained_fee_actor`) decides who may see the fee trail.
- `owner` (DB-E14, migration 0818) needs its own tenant-wide owner grant and covers the same jobs, for the work list only. The other reads refuse an owner with `PERMISSION_DENIED`, and an owner never sees the fee trail.
- The feature gate `app.mon8_feature_decision(actor,'approval_chains','retained_read')` must be open.

A job outside the caller's grants, another company's job, an unknown job, an extra that is not on the job, and a `clientContractId` filter that does not match all give the same result: `NOT_FOUND`.

| Read | Roles |
|---|---|
| Entitlement context | supervisor, surveyor, commercial_manager |
| Asked against approved | supervisor, surveyor, commercial_manager, finance |
| Work list | supervisor, surveyor, commercial_manager, finance, owner |
| Claim record | supervisor, surveyor, commercial_manager, finance (fee trail: finance only) |
| Claim search | supervisor, surveyor, commercial_manager, finance (the claim-record callers and scope) |

No contractor read ever returns resident contact details, capture text, recipient addresses, internal rationale or a free-text basis note.

### Errors

Every error response has the form `{"version":"extra-commercial-read-error.v1","code":...}` and is sent with `cache-control: no-store`.

| Code | HTTP status |
|---|---|
| `INVALID_QUERY` | 400 |
| `UNAUTHENTICATED` | 401 |
| `PERMISSION_DENIED`, `MODE_FORBIDDEN` | 403 |
| `NOT_FOUND` | 404 |
| `INCONSISTENT_WORK_INPUT` | 409 |
| `DATABASE_UNAVAILABLE` | 503 |

Raw database errors are never passed through. Anything that is not a typed error is returned as `DATABASE_UNAVAILABLE`.

### Routes (GET only)

| Route | Response version |
|---|---|
| `/api/contractor/jobs/{jobId}/site-extras/{extraId}/entitlement-context[?clientContractId=]` | `extra-entitlement-context.v1` |
| `/api/contractor/jobs/{jobId}/site-extras/{extraId}/asked-against-approved[?clientContractId=]` | `extra-asked-against-approved.v1` |
| `/api/contractor/jobs/{jobId}/site-extras/{extraId}/claim-record[?clientContractId=]` | `extra-claim-record.v1` |
| `/api/contractor/jobs/{jobId}/site-extras/{extraId}/claim-export[?clientContractId=]` | `extra-claim-export.v1` (CC-X1; a JSON attachment, rules in [extra-claim-export-v1.md](extra-claim-export-v1.md) section 2) |
| `/api/contractor/extra-work-list?state=&state=&orderReference=&rateCode=&clientContractId=&teamId=&raisedFrom=&raisedTo=` | `extra-work-list.v1` |
| `/api/contractor/extra-claim-search?status=&orderReference=&rateCode=&clientContractId=&teamId=&raisedFrom=&raisedTo=&limit=` | `extra-claim-search.v1` (section 4a) |

Rules for query parameters:

- An unknown query parameter is refused before any read.
- Every parameter except `state` may appear at most once. `state` may repeat (work list only).
- `raisedFrom` and `raisedTo` are inclusive ISO instants, and `raisedFrom` must not be later than `raisedTo`.

## 1. Entitlement context (`extra-entitlement-context.v1`)

**Order lines.** The response includes:

- the origin and current order revision, with lines (rate code, unit, exact quantity, rate);
- `orderRevisionCurrent`.

**Claimed figures.** `claimed` (coverage, instructed, claimed and priced quantities, the adjustment and the net amount) describes the extra as it is priced now, by the same rule as `rateItem`: the current binding's v2 rate-code basis (`app.extra_pricing_basis`, for a free-text extra priced against a selected code or a v2 revision), else the `app.extra_sor_revision` row the current binding prices, else (when the extra has no price binding yet) its original SOR capture. A current surveyor quote, or an extra with none of these, reads `not_recorded(CC-S1)`. The client projection (below) is not changed yet. Pricing basis v2 is part of CC-S1.

**Rate item and versions.**

- The rate item comes from the rate-list version and the item it was bound to.
- The contract version and rule version come from `app.extra_origin`.
- The current price binding includes its basis: `server_sor` with the time it was recorded, or `basis_not_recorded` for old and unpriced records.

**Duplicates.** Unresolved duplicate candidate groups come from the existing `app.extra_duplicate_unresolved`. Origin evidence ids are included.

**Entitlement (CC-S2c, migration 0789).** The context reads the entitlement state that the 0787 guard enforces, by calling the guard's own read routines (`app.xa_entitlement_flags`, `app.xa_entitlement_valid_outcome`, `app.xa_entitlement_needs_reprice`, `app.xa_entitlement_inherited_outcome`, EXECUTE for the runtime since 0789; invoker routines under the caller's tenant RLS) in the same single-statement snapshot as every other fact:

- `inclusionRule`: the job's contract-version rule, `{ recorded, ratesIncludeAncillaries: yes|no|unknown, clause }`. A version without one reads `{ recorded: false, ratesIncludeAncillaries: "unknown", clause: null }`.
- `flags`: the flags of the extra's current (latest) binding; with no binding yet, the capture-only flags (`no_rate_code`, `ancillary_rule`).
- `decision`: `{ bindingId, flags, latestDecisionNumber, validDecision, staleDecision, inheritedOutcome, needsReprice, blocked }`. `latestDecisionNumber` is the `expectedDecisionNumber` the next decide-extra-entitlement.v1 command must name (0 for none). `validDecision` is the latest decision on the current binding made against the order's current revision, with its outcome, reason code, rationale (the contractor's own; never on the client projection), flags, actor and time. `staleDecision` is true when the binding has decisions but none is valid any more. `blocked` is what `app.xa_entitlement_blocked` returns for the binding (false with no binding: the guard has nothing to hold).
- `requestEvidence`: the latest request's evidence list (0788), `{ status: "recorded", requestId, requestRevision, items }` (an empty list is recorded), `{ status: "not_recorded", requestId, requestRevision }` for a request opened before 0788, or `null` while the extra has no request.

**Rate includes (CC-R1b):** `rateIncludes` is the bound rate list's "what this rate includes" text for the rate item the extra is priced against (CC-I1, migration 0785): the current binding's v2 rate-code basis when it has one, otherwise the extra's captured rate code and version. Shape: `{ recorded: true, text }`, `{ recorded: false }` when that item has none, or `null` when the extra has no rate item. `rateItem` resolves the same way.

**Basis (CC-R1b):** a binding's `basis` is `server_sor` (ENT-3c or v2 rate-code basis), `surveyor_quoted` with its `method` (v2, 0784; the basis note stays internal), or `basis_not_recorded`.

## 2. Asked against approved (`extra-asked-against-approved.v1`)

There is one row per approval request revision. Each row has:

- the net amount (or null when unpriced);
- `status`: pending, approved, rejected, withdrawn, duplicate or superseded;
- the basis;
- the outcome, with its reason code, actor kind, whether it was decided by rule, and when it was recorded;
- step facts, with the amount approved at each step.

The summary fields are:

- `firstRequestedNetPence`;
- `pendingNetPence`: only the latest open, priced request;
- `latestUnpricedPending`;
- `approvedNetPence`: the latest approved request;
- `differencePence`: approved minus first requested.

Pending amounts are never added to approved ones, and nothing is summed across revisions.

Example (family 3): a request for £500 is rejected with `price_too_high`, then revised to £300 and approved. Both rows read with their figures. `firstRequestedNetPence=50000`, `approvedNetPence=30000`, `differencePence=-20000`.

**Not recorded until CC-S1:** `revisionReason` and `answersRequest`, which are the structured revision reasons.

## 3. Work list (`extra-work-list.v1`)

The work list covers open extras on jobs the caller is scoped to. Each item has:

- job, extra, description, order reference, rate code, client contract and team;
- when it was raised;
- `state`, `precedence`, `ownerRoles`, `nextAction`;
- `excludedMembershipIds`: the people a duplicate resolution must not be given to;
- `balance`, for billed-not-paid and part-paid items;
- `approvedNetPence`: the approved net amount, in whole pence, once the extra is approved or in a billing file. An exported extra shows the amount frozen in its billing file. It is `null` before approval, including while a new price waits after an earlier rejection. A `null` on an approved or exported item means the amount could not be read: show it as unknown, never as £0;
- `onClientOrder`: true when the client later put the work on an order line. It is then never billed as an extra;
- `stateSince`: the latest stored fact on the extra's chain;
- `ageSeconds`: server time minus `stateSince`.

The rate code, both in the item and in the `rateCode` filter, is the code the extra is priced against, resolved as `rateItem` is (the current binding's v2 rate-code basis, otherwise the captured code). The claim search (section 4a) uses the same rule, so a free-text extra later priced against a code is found by that code.

Items are sorted by precedence, then oldest first.

**"Approved, not billed yet"** is the sum of `approvedNetPence` over items in `approved_not_exported` (not in a billing file) and `exported_not_billed` (in a file, not invoiced) with `onClientOrder: false`. Count any `null` amount separately. Do not subtract the dashboard's billed figure from its approved figure: those count extras by the date they were logged. `duplicate_resolution_required` items can carry an amount but cannot be billed until the duplicate is resolved, so they stay out of the total.

### State machine

The state machine is `classifyExtraWork(extra-work-input.v1)`. It is a pure function in `packages/core`. It gives one state per open extra, with an owner role and a next action. States in §4.4 precedence order:

| # | State | Owner roles | Next action |
|---|---|---|---|
| 0 | waiting_for_evidence | operative, supervisor | add_evidence |
| 1 | waiting_for_pricing | surveyor | price (`correct_price` for a submitted price that no longer matches the order) |
| 2 | waiting_for_entitlement_decision | surveyor | decide_entitlement |
| 3 | held_unclear | surveyor | obtain_instruction |
| 4 | included_withdraw | supervisor, surveyor, commercial_manager | withdraw |
| 5 | priced_not_submitted | supervisor, surveyor | submit |
| 6 | duplicate_resolution_required | supervisor, surveyor, commercial_manager (not the excluded members) | resolve_duplicate |
| 7 | waiting_for_contractor_approval | the next company step's eligible roles | approve_or_reject |
| 8 | waiting_for_client_approval | client_approver | client_approve_or_reject |
| 9 | rejected | surveyor | revise (`correct_price` when the price no longer matches the order) |
| 10 | approved_not_exported | finance | export |
| 11 | exported_not_billed | finance | chase_billing |
| 12 | billed_not_paid | finance | chase_payment |
| 13 | part_paid | finance | chase_balance |

**Closed extras** do not appear in the list. They are those that are withdrawn, duplicate, paid, credited in full, or rejected by billing.

**Impossible snapshots** are refused with `INCONSISTENT_WORK_INPUT`. Examples: a logged extra that has a request; billing without an export; a valid `additional` decision while a rule step is still held.

**One bad extra never fails the list.** In the work list and the claim search, an extra whose own facts form an impossible snapshot is left out of `items` and named in `unreadable` (`jobId`, `extraId`, `error: "INCONSISTENT_WORK_INPUT"`), after the same filters as `items`; every other extra still reads. In the claim search, `limit` bounds `unreadable` as well as `items`, and `truncated` is true when either was cut. That extra's own reads (entitlement context, asked against approved, claim record, export) still refuse with `INCONSISTENT_WORK_INPUT`.

**Unpriced under a contract rule.** A band with `steps: []` gives a `contract_rule` step that is completed only once the extra is priced. An unpriced submission therefore waits on that step, and reads as `waiting_for_pricing`.

**Billing.** Billed, credited and paid figures are exact rationals. They come only from the stored current allocation projection.

**Entitlement states (CC-S2c).** The database feed gives the classifier the current binding's flags and valid decision, plus two inputs that mirror the guard: `reconsider` (the guard holds the binding without a flag: a decision made before an order revision, an inherited included or unclear hold, or a current non-additional decision) and `needsReprice`. A price that no longer matches the current order reads `waiting_for_pricing` for the surveyor whatever the decision says, because no decision clears it. An extra with no binding yet (a capture-time price) is fed no flags: a decision needs a binding, so its next action is `submit`, which binds it and holds the rule step. Before CC-S2c the feed sent `null` flags, so a held extra read as waiting for the supervisor (#1152 item 2). Since #1158, a submitted (awaiting approval) price that must be priced again has next action `correct_price`: `correct-held-extra.v1` (`docs/contracts/extra-entitlement-v1.md` section 10) supersedes its pending request. An unsubmitted one keeps `price`. A rejected request whose price must be priced again also has next action `correct_price`: the correction answers the rejection and accepts an unchanged net, which `revise-extra.v2` refuses.

**The evidence gate** is not fed from the database: main has no command to add evidence to an extra. `evidence` is `null`, which means the rules could not be read. It never means the evidence is missing.

## 4. Claim record (`extra-claim-record.v1`)

The claim record is contractor-only. It is assembled from existing rows and includes:

- the origin and current order;
- origin facts;
- every pricing binding, with its basis;
- every request revision, with steps and outcome;
- duplicate links, and unresolved duplicate candidate groups (the schema also allows `not_disclosed_to_role`, but v1 returns the groups to every reader role);
- the billing chain: export line, invoice lines with billed, credited and paid amounts and the balance, allocations, and billing facts (invoiced, credited, paid, payment_reversed, rejected);
- a single time-ordered `history`.

The fee trail is taken from `app.cr_fee_trail` for finance only. It gives the derivations, allocations, rule, qualifying principal and statements, with supersession. For every other role it is `not_disclosed_to_role`.

**Entitlement (CC-S2c):** `entitlement` is `{ inclusionRule, current, decisions }`: the inclusion rule, the current binding's state as in the context, and every decision on the extra in number order (with its rationale). `requestEvidence` lists every request's evidence list in request order. Each decision is also an `entitlement_decided` history event (number, outcome, reason code, binding).

**Not recorded until D5:** `billing.realConnection`. The invoice and payment chain passes in full only with a real connection.

## 4a. Claim search (`extra-claim-search.v1`)

F5 asks for the claim record to be searchable. The work list shows open extras only, so a paid, withdrawn, credited or duplicate extra could not be found to open its claim record. The claim search lists **every** extra on the caller's covered jobs, open or closed.

- **Callers and scope:** the same as the claim record (gated as `claim_record`, read through `app.cr_read_scope`). Another company's, another team's or another branch's extra is simply absent. A revoked grant gives an empty list.
- **Query** (`extra-claim-search-query.v1`): `status` is `open`, `closed` or `all` (the default). It also takes the work list's `orderReference`, `rateCode`, `clientContractId`, `teamId`, `raisedFrom` and `raisedTo`, and a `limit` from 1 to 200 (default 50). Unknown fields are refused.
- **Item:** `jobId`, `extraId`, `description`, `orderReference`, `rateCode`, `clientContractId`, `teamId` and `raisedAt`, plus one of:
  - `open: true` with the work list's `state` and `nextAction`;
  - `open: false` with `closedReason` (`withdrawn`, `duplicate`, `paid`, `credited_in_full` or `billing_rejected`).
  The state comes from the same pure classification as the work list.
- **Order:** newest raised first, with ties broken by extra id. `truncated` is true when more extras matched than `limit`; narrow the filters to see the rest.
- It never searches or returns resident contact, capture text or a client recipient. Amounts, fees and history stay in the claim record.

## 5. Client projection (`extra-client-entitlement.v1`)

The client projection is served only through the existing customer route, `POST /api/customer-portal/extra-approvals`, with `{"version":"extra-customer.v1","action":"entitlement","jobId","requestId"}`. The `requestId` must be the request of the customer's verified link.

The data comes from `identity.extra_customer_entitlement`. Only `jobguard_identity` can execute it. It uses the same link redeem/resolve checks, the same LP-11 customer scope and `app.lp6d_client_view_authority` as `extra_customer_approval`.

The projection contains only:

- `orderLines`: the origin order revision's lines;
- `claimed`: coverage, code, unit and quantities of the request's own price, never its net: since 0803 the v2 rate-code basis on the request's binding when it has one, otherwise the SOR revision a server_sor binding names, or `not_recorded(CC-S1)` (a surveyor quote);
- `rateItem`: code, unit and stored rate from the same price, or `not_recorded(CC-S1)`;
- `inclusionRule`: `not_recorded(CC-S2)`;
- `decision`: since EP-CC-S2a, `{ status: "recorded", outcome, reasonCode }` for the decision valid for the request's binding and the order's current revision, else `{ status: "none" }`; never the rationale;
- `ownDecisions`: this client's own step decisions and rejected outcomes on this extra.

The schema is strict, so the API refuses any extra field. A client cannot reach any of these:

- the claim record, fees or fee statements;
- the work list;
- other clients' decisions or other requests' links;
- internal rationale or the basis note.

The runtime role cannot execute the identity function, and the identity role cannot execute `cr_*`.

### Customer-scoped read policies

0786 adds two `SELECT` policies for `jobguard_migration`, named `lp11_extra_customer_read`:

- on `app.work_order_line`, scoped by `lp11_extra_customer_tenant('job', job_id)`;
- on `app.extra_sor_revision`, scoped by `lp11_extra_customer_tenant('issued_variation', variation_id)`.

They match only inside an open LP-11 customer scope for that job or variation. The tenant-bound `tenant_isolation` policies are unchanged.

## Full-pass dependencies

| Waits on | What it provides |
|---|---|
| CC-S1 | Pricing basis v2 and structured revision reasons: `claimed` for ordinary extras, `revisionReason`, `answersRequest`, and the client `rateItem` for non-SOR extras |
| CC-S2 | Entitlement flags, decisions, the inclusion rule, rate inclusions and the request evidence list (read since CC-S2c; the client projection's `inclusionRule` is still `not_recorded(CC-S2)`) |
| D5 | The real invoice and payment connection behind `billing.realConnection` |
