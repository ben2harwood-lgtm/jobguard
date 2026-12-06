# Extra claim export v1: A3 rulings for Q14 (contractor export) and Q15 (live scheduling)

Enterprise R1 piece A3 (workstream A, "Finish ENT-5"). Decision by the plan writer under Ben's standing instructions ("Make all the decisions, say yes, and just get it coding", 4 November 2026; full autonomy, 30 November 2026). These rulings are cautious, fail closed and easy to undo. Ben may reverse any of them. Made-up data only: nothing here opens Gate G1, D12, D16 or any release gate.

This contract settles three things the R1 plan gives to A3:

1. the older "Q01 and Q03 remain held" wording, reconciled against the pricing rulings (section 1);
2. Q14 for the **contractor-side** claim export that piece CC-X1 builds (section 2);
3. Q15 for R1: what runs without a live scheduler (section 3).

## 1. Pricing wording reconciled

`extra-approval-chain-v1.md` and `extra-approval-v1.md` once listed Q01 (pricing) and Q03 (applicable contract) as held; they now point here. For made-up data they are settled:

- **Q01** by [extra-price-rules-v1.md](extra-price-rules-v1.md) (one whole-pence net, surveyor only, revisions never edit) and [extra-price-rules-v2.md](extra-price-rules-v2.md) (every price states its basis; server-priced rate codes; v1 commands refused `BASIS_REQUIRED` and replayed only).
- **Q03** by extra-price-rules-v1.md (the contract version bound to the job's current ordered work-order revision).
- **Held prices** follow [extra-entitlement-v1.md](extra-entitlement-v1.md): a flagged binding holds the rule step until a reasoned decision, and a held pending price is corrected with `correct-held-extra.v1` (section 10), never edited.

Where older text says Q01 or Q03 is held, this section wins for made-up data. Real use still waits on Gate G1.

## 2. Q14: contractor claim export (for CC-X1)

The client-side ruling in [extra-authority-loss-v1.md](extra-authority-loss-v1.md) is unchanged: **a client has no history export**, and `export` stays `CUSTOMER_REFUSED`. This section adds one contractor export and nothing else.

### 2.1 What is exported

One extra's claim record, as one UTF-8 JSON document, version `extra-claim-export.v1`:

| Field | Meaning |
|---|---|
| `record` | Exactly the `extra-claim-record.v1` body that the same caller would read at that moment ([extra-commercial-reads-v1.md](extra-commercial-reads-v1.md) section 4), including its time-ordered `history`. |
| `exportedAt` | Server time of the read, ISO 8601 UTC. |
| `exportedByMembershipId` | The caller's membership. |
| `environment` | `synthetic_demo` until a gate opens. |
| `sha256` | SHA-256 (lowercase hex) of the canonical JSON of `record`, so a copy can be checked later against a fresh read of the same record. Canonical JSON here means: UTF-8, no whitespace, object keys sorted by UTF-16 code unit (not by locale), members with no value left out, arrays kept in order, strings and numbers as `JSON.stringify` writes them. Only JSON values are digested: a value JSON cannot hold exactly (a non-finite number, a date or other non-plain object, an empty array slot) is refused, never replaced by a stand-in. |

The export is the record, not a new projection. It cannot show anything the screen does not show to that caller, and it can never disagree with the screen at the same moment.

- **Missing history** is exported as missing: `not_recorded(...)` and `not_disclosed_to_role` markers stay as they are. Nothing is inferred or back-filled.
- **Evidence** is by reference only: evidence ids, roles and SHA-256 digests as the record already holds them. No photo, file or evidence-pack bytes are included. (Evidence packs keep their own contract.)
- **Resident data**: no structured resident field is exported. The record carries only the resident confirmation's evidence id, never a resident name, address or contact field, and the export adds none. **Free text is different**: descriptions, basis notes, rejection notes and entitlement rationale are text the contractor's own staff typed. They are exported exactly as stored, because the export must match the screen, and may therefore contain whatever was typed, including a name or address. Redacting free text would need its own projection and is not in v1.
- **Money**: amounts are the record's exact pence and exact rationals. No totals, VAT or rounding are added.
- **Fees**: the fee trail appears only for the finance reader, as in the read. For every other role it stays `not_disclosed_to_role`.

### 2.2 Who may export

The export is a `POST` from the contractor's own browser session, with the same same-origin check as the other contractor commands, because each export writes an audit event: a link on another site must not be able to record an export under someone's name. It takes no body.


The same callers as the claim-record read, checked at export time: a contractor surveyor, supervisor or commercial manager whose current grant covers the job (`job.read`), plus the retained fee reader for the fee trail. Owner and admin get no more than the read gives them.

- **No current authority means refused.** A revoked membership, a lapsed grant, another team or branch, or another company is refused with exactly the claim-record read's answer, as `extra-commercial-reads-v1.md` defines it (today `PERMISSION_DENIED` for a caller with no valid authority and `NOT_FOUND` for a missing or uncovered job or extra, so an uncovered job answers the same as an absent one). The export never adds its own refusal codes. Earlier exported copies are outside the service and are not recalled.
- **Clients never.** No client route, link or session reaches the export.

### 2.3 Audit and refusals

- A successful export appends one audit-chain event `contractor.extra.claim_exported` with the job, extra, exporting membership and the `sha256`. No free text and no record body are stored in the audit.
- Refusals are returned as typed errors and are **not stored**, consistent with extra-authority-loss-v1 (no refusal-audit table).
- No command receipt: an export changes no claim state. Asking twice gives two audit events and, if nothing changed, the same `sha256`.

### 2.4 What CC-X1 must prove

The R1-F plan's CC-X1 tests, made concrete:

1. An exported claim parses outside the service with only its published JSON schema, and its `sha256` matches a fresh read.
2. Revisions, amounts, credits and reversals in the export equal the screen's claim record for the same caller and moment, including a credited and a reversed billing fact.
3. Missing optional history appears as `not_recorded` or `not_disclosed_to_role`, never as zero or empty.
4. A revoked member, a same-company caller outside the job, another company and a client are each refused with the claim-record read's own answer. An absent job answers the same as an uncovered one. No audit event is written for a refusal.
5. No structured resident field (name, address, contact) and no evidence bytes appear in the document. A description that itself contains a name and address (for example "Replace door for Jane Smith at 12 Example Street") is exported unchanged, as on screen.
6. The client history export is still refused `CUSTOMER_REFUSED`.

## 3. Q15 for R1: no live scheduler

Q15 (live executor and scheduler activation, escalation ownership) **stays held for R1**. The ruling for made-up data:

- Overdue state is **derived on read**: the approval queue (`app.xa_queue`) compares the stored step facts and wait terms (Q08) with the server clock, so it shows overdue without any scheduler running. The work list shows the waiting step and its age the same way.
- The existing synthetic Graphile discovery and task registration may run in tests and the practice demo. It sends nothing: invitations stay `fake_email` outbox rows to `.invalid` recipients, and a queued item is never delivery evidence.
- Nothing is submitted, approved, escalated to a person, cancelled or emailed automatically by time alone. An escalation fact is still written only by the existing escalation routine where it already runs.
- Turning on a live scheduler needs its own runtime piece (workstream B) and Ben's go-ahead at a release gate. It is an explicit R1 non-goal.

**R1 release test for Q15:** with no scheduler process running, an overdue company step shows as overdue in the approval queue and as waiting, with its age, in the work list, and no outbound message, outcome or receipt is created by time passing.

## 4. Not in this contract

- Bulk or multi-extra export, scheduled exports, and export to a client or third party.
- Any real provider, real customer, real money or deployment.
- Exports of evidence packs (own contract) and of fee statements (finance contracts).

Roll forward: change these rulings by a new dated amendment here. Do not delete audit events.
