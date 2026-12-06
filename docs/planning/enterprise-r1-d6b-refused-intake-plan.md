# EP-D6b: refused intake log and rejected inbound delivery reports (plan, rev 1)

Status: plan for review. Builds on D6 (`0793`, PR #1221, merged 6 Dec 2026) and plan #1215 §7.
Migration number: `0795` (reserved in the main register).
Scope: synthetic demo only, same as D6. No real endpoint, no provider credentials, no change to what a sender sees.

## 1. Why

Done-when for D6: "An operator can explain and clear every rejected record."
Two kinds of rejected record are still missing from the screen:

1. **Refused intake attempts.** When the push or machine path refuses an input, the transaction rolls back and nothing is kept. An operator can't tell a sender that keeps failing from one that is silent.
2. **Rejected inbound delivery reports.** A finance system can send `export_delivery` with `outcome = "rejected"`. `connector.intake` stores these in `connector.input_event` (0765), but D6 reads only the outbound `app.billing_export_delivery`. The page notice says they are not shown yet.

## 2. What does not change (A4c freeze)

- `connector-input.v1`, `connector-receipt.v1`, `ConnectorInputError` (one code, no detail) and both signing recipes stay exactly as frozen.
- `ConnectorIntake.stage(bindingId, databaseToken, input)` and `ConnectorSecretStore.read(ref)` keep their signatures. `SyntheticConnectorInbound` still calls `stage` with those arguments, in that order, after reading the configured credential ref (the freeze test keeps passing unedited).
- `connector.intake` and `connector.machine_stage` keep their signatures, grantees and single overloads.
- **The sender's answer never depends on logging.** Every refusal is still `CONNECTOR_INPUT_REFUSED`. A logging failure is swallowed. Logging never turns a refusal into an acceptance or the reverse.

The new pieces are additions beside the frozen ones. That is allowed by the freeze's change rule: new functions with new names, plus an optional constructor argument.

## 3. What is recorded

One row per refused attempt, up to a daily cap. Rows hold **no body bytes and no free text** (AGENTS.md §5.7, §5.11). Stored fields:

| Field | Meaning |
|---|---|
| `tenant_id`, `binding_id` | From the server-side binding or connection, never from the request. |
| `transport` | `push_webhook`, `push_api` or `machine`. |
| `reason` | A closed enum (below). |
| `event_id` | Only when the body parsed as `connector-input.v1` far enough to read a valid `fixture:` event id **and** the signature was verified. Otherwise NULL. |
| `body_sha256`, `body_bytes` | Only when the signature was verified. Otherwise NULL. Lets the operator match a resend without storing content. |
| `received_at` | Server clock. |

Reasons (closed list; a new reason is a migration):

| Reason | When |
|---|---|
| `TOO_LARGE` | Over the transport's byte limit. |
| `STALE_OR_FUTURE` | Timestamp outside ±300 s. |
| `SIGNATURE_INVALID` | Unknown key, short key or HMAC mismatch (also machine key ref not in the authority). |
| `AUTHORITY_MISMATCH` | Machine only: signed tenant, environment or contract differ from the connection's authority. |
| `MALFORMED_BODY` | Not UTF-8 or not JSON (signature verified). |
| `SCHEMA_INVALID` | JSON that is not `connector-input.v1` (signature verified). |
| `CAPABILITY_NOT_LISTED` | Machine only: kind not in the authority, or `export_delivery` on the machine path. |
| `EVENT_ID_REUSED` | Same event id already staged with different content. |
| `REVISION_REUSED` | Same kind, subject and revision already staged under another event id. |
| `CONNECTION_INACTIVE` | The binding or connection is revoked or expired, but the presented token still matches. |
| `INTAKE_REFUSED` | Any other database refusal. |

**Not recorded:** attempts where the server cannot tie the request to a binding with its own secret. That covers an unknown machine connection, a token that doesn't match, a bad header shape, or a wrong method or path on the machine verifier. Without a binding there's no tenant to file the row under, and recording it would let anyone write into a tenant's log. The push path always has its one configured binding, so every push refusal after the credential read is recorded. Refusals before that read (wrong channel, wrong byte type) are not.

## 4. Flood control

- **Row cap:** at most 200 rows per binding per UTC day. Above the cap, attempts only increment `connector.intake_refusal_overflow(tenant_id, binding_id, day, reason, count)` (one row per key, `count` bigint, upsert).
- **Rate:** the note functions take a per-binding advisory lock (key `hashtextextended('connector-refusal:'||binding,0)`) only for the insert-or-count step, so a flood serialises on its own binding and never on another tenant's.
- Both tables have a PK, tenant-qualified FKs to the binding, `FORCE ROW LEVEL SECURITY`, and no UPDATE/DELETE grant to any runtime role. Retention follows the connector input retention (no separate purge in D6b; listed for B4).

## 5. Who writes (two authorities)

The two transports already use separate database roles. LATER-SAFETY-15 makes `connector.intake` refuse machine bindings. The log keeps that split:

- `connector.note_refusal(binding_id uuid, token text, record jsonb) RETURNS void`, EXECUTE to `jobguard_connector` only. It checks the token hash against `connector.binding` the same way `connector.intake` does. A revoked or expired binding with a matching token is still recorded, as `CONNECTION_INACTIVE`. Machine bindings are refused.
- `connector.machine_note_refusal(c uuid, token text, record jsonb) RETURNS void`, EXECUTE to `jobguard_machine` only. It checks the token the same way `connector.machine_authority` does.
- `record` is validated in SQL: transport, reason enum, `event_id` matches `^fixture:[a-z0-9_-]{1,112}$` or is NULL, `body_sha256` is 64 hex or NULL, `body_bytes` is between 0 and the transport limit or NULL, and there are no other keys. A bad record raises, and the caller swallows it.
- Both run in their **own** transaction, so a refusal's rollback can't take the log row with it. Each sets the LP-11 connector scope row the way `connector.intake` does, so RLS sees the binding's tenant. The scope row is removed before returning.
- `EVENT_ID_REUSED` / `REVISION_REUSED` / `CONNECTION_INACTIVE` are decided **inside** the note function by re-reading `connector.input_event` and the binding. The TypeScript layer never learns why the database refused, so `ConnectorInputError` stays detail-free. TypeScript sends `INTAKE_REFUSED` and SQL may refine it.

## 6. TypeScript wiring

- New optional interface, beside the frozen ones (not part of the freeze):
  `interface ConnectorRefusalLog { note(bindingId: string, databaseToken: string, record: RefusalRecordV1): Promise<void> }`
  and `interface MachineRefusalLog { note(connectionId: string, token: string, record: RefusalRecordV1): Promise<void> }`.
- `SyntheticConnectorInbound` and `FictionalMachineConnection` take it as an **optional last constructor argument**. Absent means today's behaviour, and every existing caller and test compiles unchanged.
- Each `throw new ConnectorInputError()` site inside `receive` that runs after the binding or authority is known records its reason in a local variable. The single `catch` notes it with `await log.note(...).catch(() => undefined)`, then throws `ConnectorInputError` as now. The answer and its code are identical whether logging succeeds, fails or is absent.
- Timing: the note is awaited, so a refusal's answer is a little slower than before. That's acceptable for a refused request. It is never awaited on the success path.
- `PostgresConnectorRefusalLog` / `PostgresMachineRefusalLog` call the two functions over the same dedicated pools as intake and staging.

## 7. Rejected inbound delivery reports

- `app.connector_exceptions` gains a finance-only list `inboundRejected`: rows of `connector.input_event` with `kind = 'export_delivery'` and `payload->>'outcome' = 'rejected'`, newest first, 20 rows plus `count` and `more`. The list shows the event id, subject (the export batch reference), revision and received time.
- They can be acknowledged by finance with a reason, the same way as quarantine rows. The ack table's `kind` CHECK gains `inbound_rejection` and the target is the input event (tenant-qualified FK). Same lock order, replay, `COMMAND_CONFLICT` and `ALREADY_CLEARED` rules as 0793. This is a forward migration in `0795`; 0793 is not edited.

## 8. Read model and screen

- Contract: `connector-exceptions.v2`, beside v1. `refusedIntake` becomes a list `{ count, more, overflow: [{ day, reason, count }], rows }` (rows: binding, transport, reason, event id, received time; no body hash on screen). `inboundRejected` is a new list. The route and page move to v2 in the same PR; v1 readers today are only the core schema, the db repository and their tests (checked), which move with it.
- Visibility: `refusedIntake` uses the `sync` gate (owner, tenant-wide admin, as in D6), because it is about connections and not money. `inboundRejected` uses the finance gate, because it is about billed money. A caller without the gate gets `null`, as in D6.
- The page replaces both "not shown yet" notices with the two lists. Each refusal reason gets one plain sentence and a next step. For example, `SIGNATURE_INVALID` reads "The sender's signing key doesn't match. Check which key the sender is using." and `REVISION_REUSED` reads "The sender reused a revision number for a different event. Ask the sender to send the next revision."

## 9. Tests

- **db (real PostgreSQL):**
  - Each reason is recorded with the right tenant from the binding, not the record.
  - A forged tenant in `record` is refused.
  - The connector role can't call the machine function and the reverse. PUBLIC and runtime can't call either.
  - Rows are capped at 200 per day; the overflow counter is exact under 20 concurrent callers.
  - A revoked binding with a matching token gives `CONNECTION_INACTIVE`; a wrong token records nothing.
  - SQL refines `EVENT_ID_REUSED` / `REVISION_REUSED`.
  - Another tenant's rows are never visible. RLS is forced, and runtime has no UPDATE/DELETE.
  - The list gates are applied: supervisor sees null, admin sees refusals but not rejected reports, finance sees rejected reports.
  - The `inbound_rejection` ack is bound to the event, with replay, conflict and already-cleared covered.
  - Proof JSON for 0795, migfix-7 body registration, `later-empty-tables` and the purchase-order-audit skip list are updated.
- **api:** for every reason, the answer is byte-identical with the log present, absent or throwing. The A4c freeze test passes unedited, and `stage` is still called with the frozen arguments. Pre-auth refusals call no log.
- **web:** route and page tests for v2; the ENT-D6 browser journey extended with the two lists and the axe and keyboard checks.

## 10. Decisions (builder; Ben wants builders to decide)

1. **Unauthenticated noise is not recorded.** Without a server-side binding there is no safe tenant to file it under.
2. **No body is ever stored**, only a hash and length after signature verification. That gives operators enough to match a resend without holding content.
3. **The cap is 200 rows per day plus exact overflow counts.** It is enough to explain a bad day without letting a sender fill the table.
4. **Refinement happens in SQL.** This keeps the frozen refusal detail-free in TypeScript.
5. **Rejected delivery reports can be acknowledged** in D6b rather than shown read-only, so the Done-when ("explain and clear") is met for them too.

## 11. Review route

RED (tenant isolation, a new definer, money-adjacent list): Neon plan check on this document, then the build PR gets the rule-29 pre-review, then desktop Codex.
