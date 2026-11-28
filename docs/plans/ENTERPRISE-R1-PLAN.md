# Enterprise contractor: R1 delivery plan and R2 roadmap (revision 3)

28 November 2026. Prepared for Ben Harwood. Written by Claude Fable.

**Status: the agreed build plan for the enterprise contractor product.** Ben, 28 November 2026, in chat: "accept this as the agreed build plan ... let's get building", in parallel as far as possible. Piece labels such as `A3` or `COM-1` are this plan's piece IDs. It does not amend `AGENTS.md` §5, any decision record or any release gate: D12 v4 and D16 are still `proposed`, and everything runs on made-up data until its gate opens.

**How work flows (Ben, 28 November 2026).** Where a piece needs its own specific build plan, Claude Fable writes it and Astra checks it. Claude Code on Opus 5.5 writes the code. Astra then checks the code in Codex.

**What changed from revision 2.** Astra's second review, applied as one bounded pass: the restore loop between B1 and B3 is removed; commercial tasks are renamed `COM-` so they no longer collide with release gates; the minimum-fee build and the tax task are restored; the acceptance suite is written into H3; every piece now separates what it needs to be built from what it needs to pass in full; each piece inherits its parent card's tests; the origin rule is stated in full; the pilot measure has a comparison method. The minimum-fee formula is included as Appendix A so the checker can read it.

**What it rests on.** A repository inventory at `origin/main` `daaa927ca`, Astra's audit and two reviews, and the market research in `reports/Enterprise contractor software needs.md`. Items marked *(Astra)* were not re-checked by the planner. Astra's annex with exact fixtures for the acceptance suite was not available here.

## 1. What the product is for

> Identify genuinely additional work, assemble trustworthy evidence, obtain the correct decision, reconcile it to the contractor's existing billing records, and show the value retained. *(Astra's wording)*

## 2. Decisions made by Ben (28 November)

1. Two products, two names, two looks, on one shared engine.
2. Contractor price: 10% of site-originated extras that are approved, billed and paid, plus a minimum yearly fee. Council price: fixed. First pilot: free and measured.
3. Minimum-fee formula accepted "as drafted" (Appendix A). Founder direction only; D16 is still `proposed`.
4. Astra's sequence and revised structure are the spine.

**Fee eligibility, in full (`AGENTS.md` §5.16).** An extra is site-originated when it was first raised in the product by a site user, or surfaced by the product and confirmed by the contractor; it is not on the work order, quote or instructed schedule; and it is approved, billed and paid. Imported work never becomes eligible by being re-entered.

**Capture route.** The product owns capture on site. Phone-width web capture already exists. The native app is chosen where the pilot's devices and signal need offline working; the origin rule alone does not require it.

**Still open, and Ben's to decide:** whether enterprise building restarts now, alongside the small-builder V2 work, or after V2 ships.

## 3. Three finish lines

| Release | Meaning |
|---|---|
| **R1: controlled contractor pilot** | One supported contractor workflow, real sign-in and one real connection, supported phones, correct commercial behaviour, operational evidence, and a measured no-charge pilot. |
| **R2: repeatable paid product** | Repeatable set-up, administration and support; the minimum fee built; paid agreement and collection; reporting that scales; a second company configured with supported tools and no code fork. |
| **R3: expanded offering** | Group and subcontractor features, more contract models, the council workspace, bigger building work. Each needs its own plan before it is built. |

R1 is specified in full. R2 is a roadmap with named cards. R3 is a list of opportunities.

## 4. Starting point

Everything below is merged but has run only on made-up data.

| Area | Card | State |
|---|---|---|
| Organisation, roles, clients, contracts | ENT-1 | Merged |
| Work-order import, rate lists, assignments, visits | ENT-2 | Merged |
| Operative "Log an extra" (phone-width web) | ENT-3 | Merged |
| Origin and fee rules | ENT-4a/b/c | Merged |
| Approval chain and client approval | ENT-5 | Merged, not complete. Pricing (Q01) and applicable contract (Q03) settled for made-up data by `extra-price-rules-v1.md` *(Astra)*. Exports and loss of authority (Q14) and live scheduling (Q15) still to settle. |
| Billing export, status import, reconciliation | ENT-6 | Merged |
| Fee engine and monthly statement | ENT-7 | Merged; platform-invoice hook only refuses |
| Deterministic prompts | ENT-8a | Merged |
| AI prompts | ENT-8b | Test fixtures only |
| Dashboards and baseline | ENT-9 | Merged; loads all records before filtering; 100,000-record cap *(Astra)* |
| Company sign-in and provisioning | ENT-10 | Test identity providers only. Default OIDC set-up has no issuer. The older provisioning controller is registered; the separate SCIM 2.0 controller is left out and refuses query strings *(Astra)*. |
| Northside demo | ENT-11a/b | Merged; passes end to end; human rehearsal not recorded |
| Native operative app | ENT-12 | A made-up-data risk screen; sign-in and workflow not wired in; no device evidence *(Astra)* |
| Generic connectors | ENT-13a | Merged, made-up data only |
| Named-system adapters | ENT-13b | Not started |
| Real-data gate and pilot agreement | ENT-14 | Gate always refuses, even after reading evidence; legal set is drafts |
| Real deployment, backup, restore | M0-13, LP chain | Not done for real data; shared with the small-builder product |
| Designed screens | PR #918 | Already stacks #896 and #902, on an earlier base with known test failures *(Astra)* |

## 5. Rules for this build

- **Inheritance.** Each piece inherits the current `AGENTS.md` Definition of Done and the requirements of its parent card. The piece names the tests it owns; the parent stays open until all of its tests are met. A summary here never weakens an existing guarantee. RED review names the exact revision reviewed. Builders never accept or merge their own work. The review workflow is current `AGENTS.md` §5.13, not the historical `BUILD_PLAN.md` §2.
- **Three kinds of dependency, stated on every dispatched piece.** *Build needs:* what must exist before it can be built. *Full pass needs:* what must be available before the whole behaviour can pass. *Activation gate:* what permits real use. A piece can be built and still show customer or release evidence as outstanding.
- **Review.** Independent review is for RED work only: money, sign-in, data separation, privileges, hidden data. Everything else needs green CI and separate acceptance.
- **Release gates** are always written "Gate G0", "Gate G1" and so on.
- **Spending.** No paid external work is assumed. Keep three lists: technical release evidence; what the named customer's buyers require; paid external work with cost and funding. Ben decides each purchase.
- **Stop rule.** Fix failures of the agreed tests, the existing rules and the chosen pilot journey. Everything else goes to a later list.
- **Shared files have one owner:** app and API composition, navigation and shell, package exports, generated API types, lockfiles, migration order.
- **Unchanged:** `AGENTS.md` §5.15 and §5.16; fee on payment only; the minimum is a fixed, negotiated amount per agreement version, never automatic.

## 6. R1 workstreams

### A. Baseline and contracts

| Piece | What | Build needs | Full pass needs | Done when |
|---|---|---|---|---|
| A1 | Corrected inventory at one pinned revision; refresh the stale status page, buyer questionnaire and not-claimed register. | None | None | Every statement cites current code or deployment evidence. |
| A2 | Designed screens: map how #918, #896 and #902 relate, choose one route, integrate. | None | A1's pinned revision | One revision holds the whole contractor journey with the designed screens. |
| A3 | Finish ENT-5: reconcile the later pricing ruling; settle Q14 and Q15. | None | None | Evidenced for stale approvals, revoked authority, escalation, evidence packs and simultaneous decisions. |
| A4a | Freeze the "who is this user and what may they do" interface. | None | None | Identity builders can proceed. |
| A4b | Freeze the phone's command and evidence interface. | None | None | Mobile builders can proceed. |
| A4c | Freeze connector intake. | None | None | Connector builders can proceed. |
| A5 | Product shell: working-name placeholder, front door, navigation, written feature boundary. No change to money, origin or approval logic. | A2's chosen route | None | A user of one product never lands in the other's screens. |

Each A4 interface is frozen on its own; consumers start as each lands.

### B. Runtime and operations

| Piece | What | Build needs | Full pass needs | Done when |
|---|---|---|---|---|
| B1 | Deployment, least-privilege roles, backup capability, alerts and incident controls. | None | None | The environment is ready for the restore exercise. |
| B2 | Real-data route: list every made-up-data-only path, then build a reviewed real mode. Approval evidence is looked up by the server and bound to the right company, agreement, terms and policy versions. Approval data supplied by the caller can never open real mode. | None for the list | COM-1 | Real mode opens only on that evidence; every other path still refuses. |
| B3 | Restore exercise against B1's environment: database, evidence files, audit references; totals and access reconciled. Outside actions stay off until completed and uncertain sends are reconciled; then prove that resuming cannot repeat a completed action. | B1 | None | Recovery evidence recorded against agreed targets. |
| B4 | Privacy operations: retention, export, help with rights requests, deletion and customer exit, across records, media, generated exports and backups. | None | COM-2 | Each is a rehearsed procedure matching the signed data agreement. |
| B5 | The tested candidate is the deployed one; the shared migration chain keeps both products working. | None | H2 | Proven on the release candidate. |
| B6 | Measure the test and review queue (waiting, runners, set-up, shard balance, aggregation, review wait), then fix the real bottleneck, keeping every mandatory check. One observed full run took about five hours *(Astra)*. | None | None | Representative turnaround measured before and after. |

**Gate G1** passes after B1, B3 and its other prerequisites. It is not a "done when" for B1.

### C. Identity and administration

| Piece | What | Build needs | Full pass needs | Done when |
|---|---|---|---|---|
| C1 | Real company sign-in (SAML or OIDC with a real issuer). | A4a | The customer's provider | Their provider signs users in; replayed, altered, unsigned, expired and wrongly scoped sign-ins are refused; account linking and role mapping are safe. |
| C2 | Removal of access with open browser sessions, phone sessions and queued actions. Where automatic provisioning is selected, deactivation refuses the next request; otherwise the existing time-limited-session behaviour applies. | A4a | E2 for the phone case | Enforcement point and maximum delay defined and tested. |
| C3 | Automatic provisioning, where the customer wants it. Optional; it need not block a pilot. | A4a | The customer's provider and the requests it really sends | Joiners, movers and leavers flow through with no manual edits. |
| C4 | Controlled sign-in for operatives with no company email. | A4a | None | Works under the contractor admin's control and can be revoked. |
| C5 | Separation tests across reads and writes, background jobs, exports, evidence downloads, connector identities and admin access. | None | None | Wrong company and wrong contract refused on every route. |

### D. Integrations

| Piece | What | Build needs | Full pass needs | Done when |
|---|---|---|---|---|
| D1 | For the named system: which system owns each field, stable identifiers, how changes and deletions arrive. | The named system and its documented interface and version | Customer sign-off | Signed off by the customer's IT and commercial leads. |
| D2 | Independently calculated expected outcomes: repeats, changed payloads, out-of-order updates, outages. | None | None | Exists before any adapter is judged. |
| D3 | Generic groundwork: contract fixtures, missing adapter interfaces, error and reconciliation handling. | A4c | None | Passes D2's generic cases. |
| D4 | Named inbound adapter: work orders and rate lists. | D1, D3 | The real interface | Real orders import with no duplicates on repeat delivery. |
| D5 | Named outbound adapter and status back: approved extras out; invoice, credit, payment and reversal in. | D1, D3 | The real interface | No second charge and no lost status under D2. |
| D6 | Exceptions screen: last good sync, rejected records, pending actions, owner; dry-run imports with totals. | A4c | D4 or D5 | An operator can explain and clear every rejected record. |

A payload invented locally does not count as progress towards a real vendor's system.

### E. Mobile (where the pilot needs offline working)

| Piece | What | Build needs | Full pass needs | Done when |
|---|---|---|---|---|
| E1 | Native build and runtime wiring. | A4b | None | Installs, and one made-up command completes end to end. |
| E2 | Durable offline queue. | E1 | None | Survives restart and loss of signal. |
| E3 | Resumable, verified evidence uploads. | E1 | None | Interrupted uploads finish with matching checksums. |
| E4 | Authority and conflict recovery: removed access, account switching, rejected uploads, conflicting updates, unsent work. Cache scope, encryption and offline time limit defined. | E1, E2, E3, C2 | Physical devices | Each case tested on a device. |
| E5 | Install, update and supported-device proof. | E1 | The customer's device list | Operatives install and sign in without help. |
| E6 | The complete operative journey on physical devices. | E2–E5 | Physical devices | Gate G3 passes. |

### F. Office experience and scale

| Piece | What | Build needs | Full pass needs | Done when |
|---|---|---|---|---|
| F1 | "Is this really extra?" Show the original order, the applicable rate and contract version, what the rate includes and the quantities. Flag possible duplication or inclusion. Where uncertain, an authorised person records a reasoned decision. | None | None | Work that happened never silently becomes money owed. |
| F2 | Asked against approved: keep the request, the agreed amount, the reason, the evidence and revision approved, and later changes or disputes. Reuse the revision model. | None | None | An old approval never carries over to changed terms. |
| F3 | No rate code. An authorised operative can still capture evidence with the rate or price unknown. Commercial progress is then either a controlled manual price with a saved basis and authorised approval, or held as outside the first pilot. | None | None | Unknown never becomes zero; no code is invented. |
| F4 | Every open item has an owner, state and next action. Largely already required by ENT-5 and ENT-9. | None | None | Explicit release test, not a rebuild. |
| F5 | The claim record, from order to fee statement: searchable, in time order, exportable and readable outside the service. | None | D5 for invoice and payment steps | One disputed extra can be followed end to end. |
| F6 | Dashboard: bounded database queries, paginated drill-downs, background exports. | None | None | Exact totals, permissions kept, no reliance on the record cap. |
| F7 | Performance: fix workload and targets first, then test. | None | The customer's real volumes | Measured results meet the agreed targets. |
| F8 | Accessibility across sign-in, capture, approval, reconciliation, errors and recovery. Target: WCAG 2.2 AA on the web, with matching native checks. Automated checks plus a human pass. | None | A human evaluation | Each journey meets the target. |

### COM. Commercial and service

| Piece | What | Build needs | Full pass needs | Done when |
|---|---|---|---|---|
| COM-1 | Pilot terms: D12 v4 and D16 pilot terms. | None | Ben's approval with dated evidence | Approved, and recognised by the real-data gate (B2). |
| COM-2 | Legal set: service agreement, data agreement, sub-processor list, privacy impact pack. | None | Solicitor; the customer | Reviewed and signed by the pilot customer. |
| COM-3 | Tax: replace the made-up tax label with the reviewed treatment under D02, shown correctly on live contracts and documents. | None | Accountant | Recorded and used. |
| COM-4 | Service: onboarding, access recovery and a connector incident, each rehearsed; support hours that can be delivered. | None | The customer | The customer accepts the service description. |
| COM-5 | Buyer pack from deployed-service evidence, with the three spending lists. | B1 | Any purchase Ben approves | Each claim links to evidence; nothing unbought is claimed. |
| COM-6 | Pilot measures and comparison method (section 7). | None | The customer | Agreed in writing before switch-on. |

Pilot terms (COM-1) and the paid minimum (R2-1, R2-2) are tracked separately. The free pilot does not wait for the paid minimum.

### H. Integration and release proof

| Piece | What | Build needs | Full pass needs | Done when |
|---|---|---|---|---|
| H1 | One shared scenario from capture to payment reconciliation. | None | None | Written down; every workstream builds towards it. |
| H2 | Candidate assembly and evidence register. | Ongoing | None | Each R1 claim has evidence against it. |
| H3 | The acceptance suite below. Define fixtures and expected outcomes now; run each as its components arrive; finish on the assembled candidate. | H1 | The assembled candidate | All R1 rows pass. |
| H4 | The measured pilot. | H3 | The pilot requirements below | Results agreed with the customer. |

**H3 acceptance suite.** Exact fixtures are in Astra's annex.

| # | Scenario family | R1 | R2 |
|---|---|---|---|
| 1 | Included work mistaken for an extra | Yes | |
| 2 | Unknown rates and prices | Yes | |
| 3 | A £500 request becomes a £300 approved revision | Yes | |
| 4 | Duplicate claims found before or after billing | Yes | |
| 5 | Mixed invoices, part payments, credits and reversals | Corrections to the contractor's facts; illustrative fee statements that post nothing | Compensating platform-fee postings where fees have accrued |
| 6 | Imported work re-entered on a phone to manufacture fee eligibility | Yes | |
| 7 | Access changing while sessions, queues and exports exist | Yes | |
| 8 | Interrupted offline capture and uploads | Yes, where the native route is chosen | |
| 9 | Uncertain connector delivery | Yes | |
| 10 | Free-pilot protection | No accrual, top-up, platform invoice or collection, including after retries; an unsupported conversion to paid refuses | Authorised paid activation and collection |
| 11 | Restore and safe resumption | Yes | |
| 12 | Accessibility and onboarding | Accessible core workflows; cross-company separation | Repeatable set-up of a fresh company with supported tools |

**H4 pilot requirements.** Gate G0. Gate G1. Approved D12 v4 and D16 pilot terms. A signed pilot agreement and data agreement. Gate G3 if the native route is chosen. Gate G2 for any automated prompt the pilot relies on. Gate G5 for each enabled sign-in, connector or other enterprise capability. **Gate G4-C is not required**; fee accrual, invoicing and collection stay off.

Three states are recorded separately: **pilot-ready** (engineering done), **pilot-active**, and **pilot-evaluated** (R1's commercial finish). R2 construction continues while the pilot is observed.

## 7. Pilot measurement (COM-6)

Counting newly captured extras does not show they would otherwise have been missed. Before switch-on, agree: the eligible jobs, visits and users; the comparison method and exclusions; requested, approved, billed and paid values kept separate; approval and payment delays; effort to capture, prepare and reconcile; included-work errors, duplicates and disputes; support effort and cost to serve.

## 8. First checkpoint

Before any forecast: the corrected inventory (A1); a chosen route for the designed screens (A2); the first interface frozen (A4a, b or c); a native build that completes one made-up command (E1), if the native route is likely; the shared scenario written down (H1); measured test and review turnaround (B6); a short, owned list of remaining R1 blockers.

## 9. Capacity

With four worker slots: three builders and one independent review and integration coordinator; two and two if reviews pile up. The output that counts is accepted, integrated behaviour.

## 10. What needs whom

- **Preparation on made-up data that can start without a named customer:** A1–A5, B1–B6, C1 on a test provider, C2, C4, C5, D2, D3, E1–E3, F1–F6, F8's automated part, H1.
- **Needs a named customer or real-world evidence:** C1's finish, C3, D1, D4, D5, D6's finish, E4–E6 (physical devices), F7, F8's human pass, COM-2, COM-4, COM-6, H4.
- **Needs Ben:** when enterprise building restarts; D12 v4 and D16 approval; solicitor and accountant; any spending; finding the customer; the product name; the "7 jobs at once" line in D16.

## 11. R2 roadmap

| Card | What | Depends on |
|---|---|---|
| R2-1 | New D16 version with the exact minimum-fee wording (Appendix A): agreement years, start dates, part years, cancellation, amendments, credits, reversals after year-end, tax, conversion from a free pilot. Matching changes to the plan, agent rules, tests and the code that pins the exact terms version. | Solicitor and accountant review; Ben's approval |
| R2-2 | Build the minimum: agreement-version fields for the amount and start; the calculation; a separate top-up line and posting; the statement explanation; correction, reversal and early-end behaviour. | R2-1's exact formula; independently calculated expected outcomes |
| R2-3 | Platform invoice and collection for the contractor fee. | Gate G4-C; D16 and D02 approved |
| R2-4 | Approved tax treatment on platform fee invoices and credits. | D02 |
| R2-5 | Repeatable set-up of a second company with supported tools: no code fork, no hand edits to the database. | R1 |
| R2-6 | Support at a level that can be sold. | COM-4 |
| R2-7 | Reporting at larger volume. | F6, F7 |
| R2-8 | Live AI prompts, if evidence allows. | Gate G2 |

## 12. R3: not yet specified

Each needs its own plan: the council workspace (identity and sharing boundaries, budgets owned by the council's finance system, inspection records, reasoned decisions, disputes, permission-safe comparisons, commercial terms, service acceptance); a group level and subcontractors; more contract models; bigger building work and housebuilders.

**Not building at any stage without a new decision:** scheduling and dispatch, appointments, asset registers, safety-certificate tracking, payroll and CIS, tenant messaging, drawings, a second set of accounts.

## 13. Open items and risks

- Astra's annex (exact fixtures and its feature mapping) has not been merged into this file.
- No dates: there is no pilot customer, and the customer's approval, invoice and payment cycles decide when a pilot can show cash results.
- We have not established a reliable UK-wide estimate of how much extra work goes missing. If the pilot shows little, the fee case fails.
- Operatives may resist a second app beside their job app.
- A named-system connection may cost more than expected or need the incumbent's paid help.
- Two products share one engine and one migration chain. The shell must not become a fork.

## Appendix A: minimum yearly fee formula (accepted by Ben "as drafted", 28 November)

Each year the contractor pays whichever is bigger, the minimum or the 10% fee. Never both stacked.

1. **A fixed, agreed amount.** A whole number of pence per year, ex-VAT, recorded in the contractor's agreement version. Negotiated and signed. Nothing calculates or changes it automatically.
2. **The minimum year.** Twelve monthly statements from a start month written in the agreement. Default: three months after go-live.
3. **Minimum so far.** At statement *k* (1 to 12): the yearly minimum × *k* ÷ 12, rounded once to the penny on the running figure.
4. **10% fee so far.** The total of the 10% fee lines on this year's statements, including reversals. That calculation is untouched. Below zero counts as zero here, so a refund owed to the contractor is never swallowed by the minimum.
5. **Top-up so far.** Minimum so far minus 10% fee so far, or zero if the fee is ahead.
6. **Each statement bills** that month's 10% fee lines, plus the change in the top-up since last month. The change can be negative: when the fee catches up, top-up already billed is credited back.
7. **A separate line.** The top-up is its own statement line and ledger entry. Never part of the fee base; never attached to an extra, job or client.
8. **No carry-over** of a top-up into a later year.
9. **Ending or changing.** The minimum stops at the last statement issued. Top-ups already billed stay billed. A new agreement version starts its own minimum year.
10. **Pilots.** No minimum during a free pilot.

Result at every statement: total billed so far this year = the bigger of the minimum so far and the 10% fee so far.

Example: a £30,000 minimum is £2,500 a month. At statement 2, with £1,000 of fee so far, the top-up so far is £4,000 and the month bills £1,000 fee plus £1,500 top-up. At statement 6, with £18,000 of fee so far against £15,000 of minimum, the top-up so far is zero and £3,500 billed earlier is credited back.

**Wording R2-1 still has to settle:** when the three-month delay starts for a pilot that converts to paid (planner's reading: from the day the paid agreement begins); part years; tax on the top-up and on credited top-ups.
