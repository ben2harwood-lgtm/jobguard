# Enterprise R1 D6: connector exceptions screen (plan, rev 5)

**Piece:** D6 in `ENTERPRISE-R1-PLAN.md` workstream D. **Build needs:** A4c (frozen intake, landed in #1197). **Full pass needs:** D4 or D5 (named adapters), so this build uses made-up data only.
**Done when (plan text):** an operator can explain and clear every rejected record.
**Classification:** RED (firm isolation on connector identities, new definers, one migration). Synthetic only; no gate opens.

**Rev 5 changes (Neon @ c6e89509):**
- The ack checks command replay (and `ALREADY_CLEARED`) **before** the target, so a reused command id with any other payload is `COMMAND_CONFLICT` even when that payload's target is missing (§4).
- A delivery target must be an exception **now**, using the same predicate as the deliveries list, and the ack is **bound to the state it cleared** (problem + outbox `updated_at`). A healthy delivery can never be acknowledged ahead of time, and a later failure of the same delivery brings it back (§4).
- The page is a set of company-wide lists, not one section per binding. Binding lists (owner/admin) and billing lists (finance) are separate, so billing exceptions show with zero bindings and no binding row reaches a finance-only caller (§1).
- Both definers take the shared tenant grant lock (key 54) before the role checks. Trimming rules for the reason, the role gate on "Cleared", and rejected inbound delivery events (D6b) are now spelled out.

**Rev 4 changes (Neon @ f147774e):**
- The ack has its own tenant-wide `finance` grant check (the same as §5), made **before** any target lookup, with no job-live check.
- The ack writes its own audit event through `app.lp4_seal_audit`, takes a command id, and has per-target unique constraints.
- The dry run moves to its own piece, **D6c** (§2, §7). Promotion today accepts only the seeded demo documents and opens its own transaction, so a safe dry run needs promotion generalised first. D4/D5 do that anyway.
- `materials_issue` events are listed, the 5-minute claim lease is named, the next step for expired deliveries is fixed, and the ack table's RLS is set.

**Rev 3 changes (Neon @ 6ad115db):**
- Each list now has its own database role gate. The billing lists are tenant-wide `finance` only, as in `app.cb_authority`.
- Every query filters `tenant_id = t` explicitly.
- Ack roles now use real `app.role_grant` roles and write to the audit chain, and ack targets are typed with tenant-qualified foreign keys.
- The refused-intake log moves to a separate piece, **D6b** (§7).
- The source states are now complete.
- The dry run forces its rollback (superseded by rev 4: the dry run moves to D6c).

## 1. What an operator sees

One page, `/contractor/connector-exceptions`, shows **company-wide lists**, not one section per binding. The two binding lists (last good sync, staged) are for owner/admin. The billing lists (billing held, quarantine, deliveries, cleared) are for finance. `app.billing_quarantine` and `app.billing_export_delivery` have no binding, so they are never grouped under one. A company with no bindings still sees its billing exceptions, and a finance-only caller never receives a `connector.binding` row. Each list appears only to a caller who holds its role (§5). A caller who holds none of the roles gets NOT_FOUND.

| List | Source (always `tenant_id = t`) | Role (tenant-wide grant, checked in the database) |
|---|---|---|
| Last good sync | `max(connector.input_event.received_at)` per binding, with binding expiry and revocation | `owner`, or `admin` with `scope_kind='tenant'` |
| Staged, not promoted | `connector.input_event` of kind `work_order` or `materials_issue` (the kinds promotion handles), with no `app.connector_promotion` row. `billing_status` (its own list) and delivery acknowledgement kinds (no promotion path) are excluded. | `owner`, or tenant-wide `admin` |
| Billing held | `connector.input_event` of kind `billing_status` **not yet linked** in `app.connector_promotion`, whose promotion would hold with `BILLING_COMPOSITION_REQUIRED` | tenant-wide `finance` |
| Billing quarantine | `app.billing_quarantine`, **every reason** written today: `INVALID_COMPOSITION_OR_MATCH`, `EXPORT_LINE_ALREADY_MATCHED` and the derivation-hold reasons from 0243:517 / `contractor-billing.ts:353`. Each is shown as stored with a plain-words label, and an unknown reason is shown raw rather than hidden. | tenant-wide `finance` |
| Cleared | `app.connector_exception_ack`, newest first, 20 rows with an exact count | tenant-wide `finance` (`null` for owner/admin) |
| Refused or uncertain deliveries | `app.billing_export_delivery` joined to `app.action_outbox` with status `dead_letter`, `cancelled`, `outcome_unknown`, or `executing` past its 5-minute claim lease (as in 0765), or `pending`/`retryable` whose `action_authorization` has expired or been revoked | tenant-wide `finance` |

The event id is shown in plain text from `connector.input_event` (namespace, kind, event id), and rows are keyed by `(namespace, event_id)`, never by event id alone.

"Clear" means one of the outcomes that already exist:
- reconcile, then re-deliver, for `outcome_unknown` and stuck deliveries (existing billing commands, linked rather than re-implemented). `cb_delivery_step` refuses an expired or revoked authorization, or a different finance actor, with `BILLING_FORBIDDEN`, so for those rows the next step shown is "approve the delivery again" (the existing approve-delivery command);
- acknowledge with a reason (§4, new) for quarantine and deliveries.

Staged and billing-held events are cleared by promotion. D6 adds no promotion route: the staged list links to the existing synthetic page `/contractor/connector-promotions`. Nothing is deleted.

## 2. Dry-run imports (moved to D6c)

D6 ships no dry run, for two reasons:
- `app.connector_promotion` accepts only the seeded demo documents and the seeded demo client (0754).
- `ConnectorPromotionRepository.promote()` opens and commits its own `withTenant`, so nesting it under a rollback would deadlock on the tenant fence.

A safe dry run needs an in-transaction promotion helper over general documents, with the §5 role gate and the binding checked first, and only content refusals reported as `wouldRefuse` (`NOT_FOUND` and authentication errors pass through). That helper is work D4/D5 do for named adapters, so D6c plans the dry run on top of it. The D6 page shows no dry-run control.

## 3. Migration (one number, claimed only when building)

The migration adds:
- table `app.connector_exception_ack`;
- definer `app.connector_exception_ack(...)` (§4), with the table's RLS through `app.lp11_policy_tenant()` like the post-0765 tables (0787, 0788);
- definer `app.connector_exceptions(p_session)` (§5);
- runtime `EXECUTE` on both definers;
- the proof updates that go with them: `packages/db/test/migration-proofs/` catalog, tenancy and LP-0 entries, `test/later-empty-tables.ts`, and the purchase-order-audit deferred list.

## 4. Acknowledge with a reason

The acknowledgement table is:

```
app.connector_exception_ack(
  tenant_id, id, command_id,
  kind text CHECK (kind IN ('quarantine', 'delivery')),
  quarantine_id uuid NULL, delivery_id uuid NULL,
  actor_membership_id, reason_hash, reason_length, recorded_at)
```

Its constraints:
- Exactly one target column is set, matching `kind`.
- Tenant-qualified foreign keys: `(tenant_id, quarantine_id) → app.billing_quarantine` and `(tenant_id, delivery_id) → app.billing_export_delivery`.
- `UNIQUE (tenant_id, quarantine_id)`, `UNIQUE (tenant_id, delivery_id, cleared_problem, cleared_outbox_updated_at)` and `UNIQUE (tenant_id, command_id)`. A delivery ack records the problem and the outbox row's `updated_at` it cleared (both null for quarantine).
- The table is immutable: update and delete are rejected by trigger, and a `BEFORE TRUNCATE` trigger refuses truncation.
- `FOREIGN KEY (tenant_id, actor_membership_id)` references the actor's membership.

The definer is `app.connector_exception_ack(p_session uuid, p_command uuid, p_kind text, p_target uuid, p_reason text)`. It runs in this order:
0. Synthetic only (`current_database() = 'jobguard_synthetic_demo'`, else `MODE_FORBIDDEN`). The tenant is `current_setting('app.tenant_id')` as set by the verified session. The definer takes the shared tenant grant lock `pg_advisory_xact_lock_shared(hashtextextended(t::text, 54))`, as 0549 and 0786 do, before it reads grants, so a concurrent revocation cannot race the check.
1. **Authority first, before any target lookup.**
   - The actor comes from `app.contractor_session(p_session)` for the tenant: an active, unrevoked member with an unrevoked **tenant-wide `finance` role grant**. This is the same grant test as the §5 billing lists.
   - It does not test `membership.role`, so a member whose base role differs (SSO, dual role) but who holds the grant is treated as in §5.
   - It runs no job-live check, so held rows on invoiced, paid or closed jobs can still be cleared.
   - No grant gives `NOT_FOUND` whatever the target, so an unauthorised caller cannot tell which targets exist.
   - Input is then validated (`INVALID_COMMAND`), and a per-tenant ack advisory lock is taken.
2. **Idempotency, before the target (AGENTS.md §5.4):**
   - The same `p_command` with the same kind, target, reason hash and actor replays the stored ack.
   - The same `p_command` with any other payload is `COMMAND_CONFLICT`, even when that payload's target does not exist or is of another kind.
3. **The target must be an exception now**, in this tenant; otherwise `NOT_FOUND`, the same code as for another company's id.
   - A quarantine target must be an `app.billing_quarantine` row.
   - A delivery target must match **the same predicate as the deliveries list** (§1): `dead_letter`, `cancelled`, `outcome_unknown`, `executing` past the 5-minute lease, or `pending`/`retryable` with an expired or revoked authorization. A healthy `pending`, `retryable`, freshly `executing` or `succeeded` delivery is `NOT_FOUND`. Because the ack is immutable and unique per delivery, this stops a delivery from being acknowledged ahead of time and then hidden when it later goes wrong. The code keeps the two predicates side by side, with a comment.
   - A delivery ack is bound to the state it cleared: the current `problem` and the outbox row's `updated_at`. The list hides a delivery only while an ack matches its current state. If the same delivery later fails in another way, or its outbox row changes (a retry, a new claim, an expiry), it comes back and can be acknowledged again.
   - A new command on a target whose current state is already acked is `ALREADY_CLEARED`, and the first ack stands.
4. The reason is 1 to 500 characters, counted as typed. A reason that is empty or only whitespace is refused, and nothing is trimmed before hashing. Free text is never stored (AGENTS.md §5.7):
   - The ack row keeps `reason_hash` and `reason_length`.
   - The audit event is written in the same transaction by calling `app.lp4_seal_audit(..., 'checked_operation')` directly, as 0754 does. Its event type is `connector.exception_acknowledged`.
   - Its references are `{ commandId, kind, target, reasonLength }`, every value a string, because 0758 rejects references that are not strings. Its hashes are `{ reason }`.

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

- **Two companies with a binding each:** company A's lists, counts and ack contain nothing of company B's. B's quarantine or delivery id used in A's ack gives NOT_FOUND.
- **Roles:**
  - `owner` sees sync and staged but not the billing lists.
  - Branch-scoped `admin` gets NOT_FOUND.
  - Tenant-wide `finance` sees only the billing lists.
  - A revoked grant sees nothing.
- **Two bindings in one company sharing an `event_id`** in different namespaces: the list rows stay distinct.
- **Ack:**
  - A caller without the tenant-wide `finance` grant gets NOT_FOUND for real and for missing targets alike, and the actor comes from the session.
  - A member whose base role is `read_only` but who holds the finance grant can ack.
  - A row on a closed job can be acked.
  - A non-existent target gives NOT_FOUND.
  - The same command replays, the same command with another reason is COMMAND_CONFLICT, and a new command on an acked target is ALREADY_CLEARED.
  - The audit event carries the hash and no free text.
  - Acked rows move to "Cleared" and stay there.
- **Delivery states:** each of `dead_letter`, `cancelled`, `outcome_unknown`, stuck `executing`, expired authorization and revoked authorization appears in the list.
- **Web:** the page renders each list at 360 px and on desktop, shows "not shown for your role" for a `null` list, and shows the banner "Practice sandbox — synthetic data; nothing is sent or charged".

## 7. Out of scope

These are left out of D6:
- named-system adapters (D4, D5), real endpoints, and alerts or emails about exceptions;
- editing or deleting staged facts;
- wiring the promotion route;
- the dry run (**D6c**, own plan, after D4/D5 generalise promotion).

**D6b (separate piece, own plan): refused intake log.** Today a refused intake rolls back and nothing records it. Recording it safely needs three things:
- capture before `stage()` in both `SyntheticConnectorInbound.receive` and `FictionalMachineConnection.receive`, for bad JSON, bad schema and unlisted capabilities;
- separate authorities for the push path (`jobguard_connector`, token verify) and the machine path (`jobguard_machine`, `machine_authority`), because LATER-SAFETY-15 makes `connector.intake` reject machine bindings;
- a per-day counter table for overflow above the row cap.

Until D6b lands, the page says "Refused intake attempts are not recorded yet". The Done-when is therefore met for every rejected record that is stored today: quarantine, deliveries and holds.

## 8. Decisions (builder, rev 4; Ben wants builders to decide)

1. **The refused-intake log moves to D6b.** Doing it properly touches two transports, two database roles and a counter table, which is a piece of its own. D6 ships the screen over the data that is stored today.
2. **The dry run moves to D6c.** Today's promotion only takes seeded demo documents and runs its own transaction. A dry run built on it now would either test nothing real or need promotion reworked, which D4/D5 already own.
3. **Both ack kinds are tenant-wide `finance` only**, because quarantine and deliveries are both billed-money records. `owner` and tenant-wide `admin` see sync and staged rows. No invented role names are used.
