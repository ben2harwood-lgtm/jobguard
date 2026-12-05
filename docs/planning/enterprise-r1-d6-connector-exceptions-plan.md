# Enterprise R1 D6: connector exceptions screen (plan, rev 3)

**Piece:** D6 in `ENTERPRISE-R1-PLAN.md` workstream D. **Build needs:** A4c (frozen intake, landed in #1197). **Full pass needs:** D4 or D5 (named adapters), so this build uses made-up data only.
**Done when (plan text):** an operator can explain and clear every rejected record.
**Classification:** RED (firm isolation on connector identities, new definers, one migration). Synthetic only; no gate opens.

**Rev 3 changes (Neon @ 6ad115db):**
- Each list now has its own database role gate. The billing lists are tenant-wide `finance` only, as in `app.cb_authority`.
- Every query filters `tenant_id = t` explicitly.
- Ack roles now use real `app.role_grant` roles and write to the audit chain, and ack targets are typed with tenant-qualified foreign keys.
- The refused-intake log moves to a separate piece, **D6b** (§7).
- The source states are now complete.
- The dry run forces its rollback.

## 1. What an operator sees

One page, `/contractor/connector-exceptions`, has one section per `connector.binding` in the actor's company. Each list appears only to a caller who holds its role (§5). A caller who holds none of the roles gets NOT_FOUND.

| List | Source (always `tenant_id = t`) | Role (tenant-wide grant, checked in the database) |
|---|---|---|
| Last good sync | `max(connector.input_event.received_at)` per binding, with binding expiry and revocation | `owner`, or `admin` with `scope_kind='tenant'` |
| Staged, not promoted | `connector.input_event` of **kind `work_order` only**, with no `app.connector_promotion` row. `billing_status` and any delivery acknowledgement kinds are excluded. | `owner`, or tenant-wide `admin` |
| Billing held | `connector.input_event` of kind `billing_status` **not yet linked** in `app.connector_promotion`, whose promotion would hold with `BILLING_COMPOSITION_REQUIRED` | tenant-wide `finance` |
| Billing quarantine | `app.billing_quarantine`, **every reason** written today: `INVALID_COMPOSITION_OR_MATCH`, `EXPORT_LINE_ALREADY_MATCHED` and the derivation-hold reasons from 0243:517 / `contractor-billing.ts:353`. Each is shown as stored with a plain-words label, and an unknown reason is shown raw rather than hidden. | tenant-wide `finance` |
| Refused or uncertain deliveries | `app.billing_export_delivery` joined to `app.action_outbox` with status `dead_letter`, `cancelled`, `outcome_unknown`, or `executing` past its claim lease, or `pending`/`retryable` whose `action_authorization` has expired or been revoked | tenant-wide `finance` |

The event id is shown in plain text from `connector.input_event` (namespace, kind, event id), and rows are keyed by `(namespace, event_id)`, never by event id alone.

"Clear" means one of the outcomes that already exist:
- reconcile, then re-deliver, for deliveries (existing billing commands, linked rather than re-implemented);
- acknowledge with a reason (§4, new) for quarantine and deliveries.

Staged and billing-held events are cleared by promotion. **D6 does not wire a promotion route.** `ConnectorPromotionRepository` has no Nest controller on main, so the list shows "Promotion is not available in this build yet" plus the dry run (§2). Nothing is deleted.

## 2. Dry-run imports with totals

A dry run takes one staged `work_order` event, keyed by `(binding_id, namespace, event_id)`. It runs inside `withTenant` under the same tenant advisory lock as promotion:

1. Run the existing promotion code for that event in the transaction.
2. Read the uncommitted `work_order_revision` and `work_order_line` rows it created. Those give the totals: orders created, revisions created, lines added, changed and removed, and **net pence per order**, since a payload can carry several orders.
3. **Force the rollback.** Throw a private `DryRunRollback` error that carries the result, and catch it outside `withTenant`. `withTenant` commits on normal return (`tenant-context.ts:193-197`), so the code never returns normally from inside the dry run. A `WorkOrderError` raised by promotion is also turned into `DryRunRollback` with `wouldRefuse: code`.
4. If the event is already promoted, return `{ alreadyPromoted: true, totals: null }` without running anything.

The response is `connector-dry-run.v1`:

```
{ bindingId, namespace, eventId, alreadyPromoted, totals | null, wouldRefuse: null | code, realExternalActions: 0 }
```

A test compares row counts before and after in every table that promotion touches: `import_batch`, work orders, revisions, lines, `audit_event`, `command_receipt` and `action_outbox`.

Billing-status events get no dry run. Their hold reason is shown instead.

## 3. Migration (one number, claimed only when building)

The migration adds:
- table `app.connector_exception_ack`;
- definer `app.connector_exception_ack(...)` (§4);
- definer `app.connector_exceptions(p_session)` (§5);
- runtime `EXECUTE` on both definers;
- the proof updates that go with them: `packages/db/test/migration-proofs/` catalog, tenancy and LP-0 entries, `test/later-empty-tables.ts`, and the purchase-order-audit deferred list.

## 4. Acknowledge with a reason

The acknowledgement table is:

```
app.connector_exception_ack(
  tenant_id, id,
  kind text CHECK (kind IN ('quarantine', 'delivery')),
  quarantine_id uuid NULL, delivery_id uuid NULL,
  actor_membership_id, reason_hash, reason_length, recorded_at)
```

Its constraints:
- Exactly one target column is set, matching `kind`.
- Tenant-qualified foreign keys: `(tenant_id, quarantine_id) → app.billing_quarantine` and `(tenant_id, delivery_id) → app.billing_export_delivery`.
- `UNIQUE (tenant_id, kind, coalesce(quarantine_id, delivery_id))`.
- The table is immutable: update and delete are rejected by trigger.

The definer is `app.connector_exception_ack(p_session uuid, p_kind text, p_target uuid, p_reason text)`:
- The actor comes from the session, never from the caller.
- Both kinds require tenant-wide `finance` (the `app.cb_authority(p_session, job, true)` path), because both concern billed money.
- The target must exist in the tenant; otherwise NOT_FOUND, the same code for another company's id.
- A second ack of the same target is a replay, which returns the first ack.
- The reason is 1 to 500 characters. Free text is **not** stored in audit: per AGENTS.md §5.7, the audit event (`app.cb_audit`, in the same transaction) carries `kind`, the target, `reason_hash` and `reason_length`. The ack row keeps the same hash and length, and the reason text itself is not persisted.

An acked row drops out of the open list and stays visible under "Cleared", showing the actor and the time.

## 5. Read boundary

There is one definer read, `app.connector_exceptions(p_session uuid)`:
- The tenant comes from the verified session (`app.contractor_session`). Every subquery filters `tenant_id = t` explicitly, because `connector.binding` has a `USING (true)` policy for `jobguard_migration` and RLS would not catch a missing filter.
- There are no demo client names or other fixed client checks.
- Each list in §1 is computed only if the actor holds that list's tenant-wide grant, unrevoked and active. Otherwise the list is `null`, not empty, so the page says "not shown for your role".
- If every list is `null`, the read raises NOT_FOUND.
- Branch- or region-scoped `admin` grants see nothing in v1, because bindings are company-wide.
- Bounded: 20 rows per list, exact counts and a `more` flag.

## 6. Tests (all synthetic)

- **Two companies with a binding each:** company A's lists, counts, dry run and ack contain nothing of company B's. B's quarantine or delivery id used in A's ack, and B's `(namespace, event_id)` used in A's dry run, both give NOT_FOUND.
- **Roles:**
  - `owner` sees sync and staged but not the billing lists.
  - Branch-scoped `admin` gets NOT_FOUND.
  - Tenant-wide `finance` sees only the billing lists.
  - A revoked grant sees nothing.
- **Two bindings in one company sharing an `event_id`** in different namespaces: the dry run and the list rows stay distinct.
- **Dry run:** totals equal those of the real promotion that follows, a multi-order payload gives per-order net pence, every touched table has the same row count afterwards, and a refused payload gives `wouldRefuse`.
- **Ack:**
  - A role other than `finance` is refused, and the actor comes from the session.
  - A non-existent target gives NOT_FOUND, and a second ack is a replay.
  - The audit event carries the hash and no free text.
  - Acked rows move to "Cleared" and stay there.
- **Delivery states:** each of `dead_letter`, `cancelled`, `outcome_unknown`, stuck `executing`, expired authorization and revoked authorization appears in the list.
- **Web:** the page renders each list at 360 px and on desktop, shows "not shown for your role" for a `null` list, and shows the banner "Practice sandbox — synthetic data; nothing is sent or charged".

## 7. Out of scope

These are left out of D6:
- named-system adapters (D4, D5), real endpoints, and alerts or emails about exceptions;
- editing or deleting staged facts;
- wiring the promotion route.

**D6b (separate piece, own plan): refused intake log.** Today a refused intake rolls back and nothing records it. Recording it safely needs three things:
- capture before `stage()` in both `SyntheticConnectorInbound.receive` and `FictionalMachineConnection.receive`, for bad JSON, bad schema and unlisted capabilities;
- separate authorities for the push path (`jobguard_connector`, token verify) and the machine path (`jobguard_machine`, `machine_authority`), because LATER-SAFETY-15 makes `connector.intake` reject machine bindings;
- a per-day counter table for overflow above the row cap.

Until D6b lands, the page says "Refused intake attempts are not recorded yet". The Done-when is therefore met for every rejected record that is stored today: quarantine, deliveries and holds.

## 8. Decisions (builder, rev 3; Ben wants builders to decide)

1. **The refused-intake log moves to D6b.** Doing it properly touches two transports, two database roles and a counter table, which is a piece of its own. D6 ships the screen over the data that is stored today.
2. **The dry run is rollback-based and forces its rollback** with a private thrown error. It runs under the same tenant advisory lock as promotion, and a test proves that no row survives.
3. **Both ack kinds are tenant-wide `finance` only**, because quarantine and deliveries are both billed-money records. `owner` and tenant-wide `admin` see sync and staged rows. No invented role names are used.
