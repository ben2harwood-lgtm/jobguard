# Enterprise R1 D6: connector exceptions screen (plan, rev 2)

**Piece:** D6 in `ENTERPRISE-R1-PLAN.md` workstream D. **Build needs:** A4c (frozen intake, landed in #1197). **Full pass needs:** D4 or D5 (named adapters), so this build is made-up data only.
**Done when (plan text):** an operator can explain and clear every rejected record.
**Classification:** RED (firm isolation on connector identities; a new definer read; one migration). Synthetic only; no gate opens.

## 1. What an operator sees

One page, `/contractor/connector-exceptions`, for a contractor admin or office manager with the existing import permission. It has one section per connector binding in the actor's company.

| Row | Source today | Shown as |
|---|---|---|
| Last good sync | `max(connector.input_event.received_at)` per binding | Time, event id and kind of the newest staged event; "never" if none. Binding expiry and revocation shown beside it. |
| Pending actions: staged, not promoted | `connector.input_event` left join `app.connector_promotion` | Count and the oldest 20, each with "Promote" (the existing promotion route) or "Dry run". |
| Pending actions: billing held | input events of kind `billing_status` whose promotion is held (`BILLING_COMPOSITION_REQUIRED`) | Count and the oldest 20, with the reason in plain words. |
| Rejected records: billing quarantine | `app.billing_quarantine` (reason `INVALID_COMPOSITION_OR_MATCH`) | Job, contract, fact id, reason, time. |
| Rejected records: refused deliveries | `app.billing_export_delivery` joined to `app.action_outbox` in `dead_letter`, `cancelled`, or `pending`/`retryable` past authorization expiry | Batch, status, next step ("re-authorise and resend" or "reconcile first"). |
| Rejected records: refused intake | **New**, see §3 | Count by day and the newest 20, with event id and hash only. |
| Owner | Fixed by row kind | "Office manager" for promotion and dry runs, "Finance" for billing holds, quarantine and deliveries, "Connector admin" for refused intake and expiry. |

"Clear" means one of three existing outcomes per row: promote (staged events), reconcile then re-deliver (deliveries, existing commands), or acknowledge with a reason (quarantine and refused intake; new, §4). Nothing is deleted.

## 2. Dry-run imports with totals

A dry run runs the existing promotion for one staged work-order event inside a transaction. It collects the totals (new orders, new revisions, lines added, changed and removed, and net pence of the order) and then rolls back. It reuses the promotion code exactly, so dry-run and real totals cannot drift. The response is `connector-dry-run.v1`, `{ eventId, totals, wouldRefuse: null | code, realExternalActions: 0 }`. No audit row, command receipt or outbox entry survives. A test proves this by comparing row counts in every affected table before and after.

Billing-status events get no dry run in v1. Their promotion is already held when composition is missing, and the held reason is shown instead.

## 3. Refused intake attempts (the only new data)

Today a refused `connector.intake` call raises `CONNECTOR_INPUT_REFUSED` and rolls back, so nothing records it. The freeze (A4c) keeps the SQL signature, the refusal code and its absence of detail.

Proposal:
- New table `connector.intake_refusal(tenant_id, binding_id, id, event_id_hash, input_hash, refused_at)`. RLS is the same as `input_event`, and the table is immutable.
- New definer `connector.note_refusal(binding_id uuid, token text, input jsonb)`, executable only by `jobguard_connector`. It re-verifies the token exactly as `intake` does. **If the token does not verify, it records nothing and returns null**, so an unauthenticated caller can never write into a company's list. Otherwise it stores hashes only (no payload), with a per-binding cap of 1,000 rows per day; above the cap it counts without storing.
- The adapter seam (`ConnectorIntake.stage`) is unchanged. The adapter implementation calls `note_refusal` in its own transaction after catching `CONNECTOR_INPUT_REFUSED`. This is "better error handling" under the freeze's change rule and needs no `v2`.

Migration: one new number (next free in the register) for the table, the two definers in §3 and §4, and the read routine in §5.

## 4. Acknowledge with a reason

New definer `app.connector_exception_ack(p_session uuid, p_kind text, p_ref text, p_reason text)`. `p_kind` is one of `quarantine` or `refusal`. The reason is 1 to 500 characters. It writes an immutable `app.connector_exception_ack` row with the actor membership taken from the session and never from the caller. A row with an ack drops out of the open list and stays visible under "Cleared". Office manager or finance roles only, checked in the database.

## 5. Read boundary

One definer read, `app.connector_exceptions(p_session uuid)`, in the same style as `app.connector_promotion(...)` (0639):
- Tenant from the verified session, never from input. Bindings of other companies are never joined.
- Same import-permission check as promotion. Without it the read raises NOT_FOUND, with no partial list.
- Bounded: 20 rows per list plus exact counts, and a `more` flag per list.

## 6. Tests (all synthetic)

- Two companies, each with a binding: every list, count and dry run for company A contains nothing of company B's (C5-style). B's event id, used in A's ack or dry run, gives NOT_FOUND.
- A wrong or expired token passed to `note_refusal` writes nothing, and the per-day cap holds.
- Dry run: totals equal those of the real promotion that follows, and no table changes after a dry run.
- Ack: wrong role refused; actor comes from the session; acked rows move to "Cleared" and stay there.
- Web: the page renders each row kind at 360 px and desktop, and says "Practice sandbox — synthetic data".

## 7. Out of scope

Named-system adapters (D4, D5), real endpoints, alerts or emails about exceptions, editing or deleting staged facts, and resending refused intake.

## 8. Decisions (builder, rev 2; Ben wants builders to decide)

1. **Refused intake is recorded on both the push path and the machine path, through `note_refusal`.** It re-verifies the binding token exactly as `intake` does and writes nothing for an unverified token, so only an authenticated binding can add to its own company's list. The machine path already authenticates before staging and calls the same routine. Recording only machine refusals would leave webhook and SFTP refusals invisible, which defeats the screen.
2. **The dry run is rollback-based.** It takes the same tenant advisory lock as promotion, so it waits behind a real promotion and never runs beside one. Totals come from the promotion code itself, so they cannot drift. A test proves that no row survives in any affected table.
3. **Acknowledging a quarantine row is finance-only.** It concerns billed money facts. Acknowledging a refused intake row is office manager or connector admin. Both are checked in the database.
