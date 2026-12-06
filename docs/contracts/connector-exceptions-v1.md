# Connector exceptions screen v1 (EP-D6)

Status: synthetic demo only (`MODE_FORBIDDEN` elsewhere). Plan: `docs/planning/enterprise-r1-d6-connector-exceptions-plan.md` (PR #1215, rev 4). Migration `0793_connector_exceptions.sql`.

## Read: `app.connector_exceptions(p_session uuid)` → `connector-exceptions.v1`

One read for the office. Each list is `{ count, more, rows (≤ 20) }`, or `null` when the caller's role may not see it. Every list filters `tenant_id` explicitly as well as through RLS. A caller with no qualifying tenant-wide grant gets `NOT_FOUND`.

| List | Who sees it (unrevoked, tenant-wide `role_grant`) | Rows |
|---|---|---|
| `sync` | owner, admin | connector bindings: expiry, revocation, last event |
| `staged` | owner, admin | work-order and materials-issue events not yet promoted (promote at `/contractor/connector-promotions`) |
| `billingHeld` | finance | billing-status events held for `BILLING_COMPOSITION_REQUIRED` |
| `quarantine` | finance | unacknowledged `billing_quarantine` rows; reason shown in plain words by `connectorQuarantineLabel` (unknown reasons shown as stored) |
| `deliveries` | finance | unacknowledged export deliveries that are `dead_letter`, `cancelled`, `outcome_unknown`, executing for over 5 minutes, or whose authorization was revoked or expired. `nextStep` is `reconcile`, or `approve_again` for revoked/expired authorizations |
| `cleared` | finance | acknowledgements, newest first |

`refusedIntake` is always `"not_recorded"`: the refused-intake log is EP-D6b. Inbound `export_delivery` input events with `outcome = 'rejected'` are not listed here either; they go with D6b. The rollback dry run is EP-D6c.

## Write: `app.connector_exception_ack(p_session, p_command, p_kind, p_target, p_reason)` → `connector-exception-ack.v1`

Finance only. The order of checks is: synthetic mode, the shared tenant grant lock (key 54, so a concurrent revocation cannot race the check), authority (else `NOT_FOUND`, whatever the target), input (`INVALID_COMMAND`), a per-tenant ack lock, command replay (same payload returns `replayed: true`; any other payload `COMMAND_CONFLICT`, even when its target is missing), then the target: it must be in this company and be an exception now (else `NOT_FOUND`), then already acknowledged (`ALREADY_CLEARED`), insert, audit.

A delivery target must match the same predicate as the `deliveries` list, so a healthy pending, retrying, freshly executing or succeeded delivery can never be acknowledged ahead of time. A delivery ack is **bound to the state it cleared**: it records the problem and the outbox row's `updated_at`, and the list hides the delivery only while an ack matches its current state. If the same delivery later fails in another way or its outbox row moves on, it is listed again and can be acknowledged again; `cleared` rows carry `clearedProblem` (null for quarantine). The reason is hashed exactly as typed; a reason that is empty or only spaces is refused, and the length is in characters.

- `app.connector_exception_ack` stores the reason only as SHA-256 plus length (1–500 characters, not blank). Rows are immutable and cannot be truncated; the runtime has no table privileges.
- Unique on `command_id`, on `quarantine_id`, and on (`delivery_id`, `cleared_problem`, `cleared_outbox_updated_at`); exactly one target is set; tenant foreign keys to the quarantine row, the delivery and the actor's membership.
- Audit: `connector.exception_acknowledged` through `lp4_seal_audit`, subject type `connector-exception`, references `commandId`, `kind`, `target`, `reasonLength`, plus the reason hash. No free text.
- Acknowledging records that a person has looked; it does not change the quarantine, the delivery or any money.

## HTTP

`GET /api/contractor/connector-exceptions` lists; `POST` acknowledges. Cookie `jg_session`; POST requires a trusted browser origin. Errors use `connector-exception-error.v1`: 401 `UNAUTHENTICATED`, 403 `MODE_FORBIDDEN`, 404 `NOT_FOUND`, 409 `COMMAND_CONFLICT` / `ALREADY_CLEARED`, 422 `INVALID_COMMAND`, 503 `DATABASE_UNAVAILABLE`. Responses are `no-store`.

Screen: `/contractor/connector-exceptions`.
