# EP-D6b: refused intake log and rejected inbound delivery reports (plan, rev 2)

Status: plan for review. Rev 2 answers Neon r1 on #1236 (five blocking points: input-event ack key, SQL refinement, expired bindings and the LP-11 scope, machine inactive path, pre-auth reasons). Builds on D6 (`0793`, PR #1221, merged 6 Dec 2026) and plan #1215 §7.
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
| `SIGNATURE_INVALID` | Unknown key, short key or HMAC mismatch (also machine key ref not in the authority). |
| `AUTHORITY_MISMATCH` | Machine only: signed tenant, environment or contract differ from the connection's authority. |
| `MALFORMED_BODY` | Not UTF-8 or not JSON (signature verified). |
| `SCHEMA_INVALID` | JSON that is not `connector-input.v1` (signature verified). |
| `CAPABILITY_NOT_LISTED` | Machine only: kind not in the authority, or `export_delivery` on the machine path. |
| `CONNECTION_INACTIVE` | The binding or machine connection is revoked, disconnected or expired, but the server's own token for it still matches the stored hash. Decided in SQL (§5). |
| `INTAKE_REFUSED` | The database refused staging (for example a reused event id or revision, a replayed nonce, or a closed job). |

Rev 2 drops `TOO_LARGE`, `STALE_OR_FUTURE`, `EVENT_ID_REUSED` and `REVISION_REUSED`:

- **Byte limit and clock skew are checked before any credential read** on both transports (`inbound.ts`, `machine.ts`; `inbound.test.ts` asserts the secret store is not read on clock skew). Recording them would mean reading secrets for unauthenticated oversized or stale requests, so they stay unrecorded.
- **Reuse can't be told apart safely in SQL.** `REVISION_REUSED` keys on `(namespace, kind, subject, revision)` and `EVENT_ID_REUSED` compares `semantic_hash` against the canonical input, neither of which the log record carries (no body, by design). A plain "event id exists" check would mislabel a nonce replay or a lost-ack retry. These land as `INTAKE_REFUSED`, and the screen sentence names the likely causes.

**Not recorded:** attempts where the server cannot tie the request to a binding with its own secret, and attempts refused before the credential read. That covers an unknown machine connection, a server token that doesn't match the stored hash, a bad header shape, a wrong method or path, an oversized body, a stale or future timestamp, and (push) a wrong channel or byte type. Without a binding there's no tenant to file the row under, and recording it would let anyone write into a tenant's log. The push path has its one configured binding, so every push refusal after the credential read is recorded (at most 200 a day, §4). On the machine path a refusal is recorded once the server's token for the named connection has been read (§6).

## 4. Flood control

- **Row cap:** at most 200 rows per binding per UTC day. Above the cap, attempts only increment `connector.intake_refusal_overflow(tenant_id, binding_id, day, reason, count)` (PK `(tenant_id, binding_id, day, reason)`, `count` bigint, upsert).
- **Rate:** the note functions take a per-binding advisory lock (key `hashtextextended('connector-refusal:'||binding,0)`) only for the insert-or-count step, so a flood serialises on its own binding and never on another tenant's.
- Both tables have a PK, tenant-qualified FKs to the binding, `FORCE ROW LEVEL SECURITY`, and no UPDATE/DELETE grant to any runtime role. Retention follows the connector input retention (no separate purge in D6b; listed for B4).
- Both tables live in schema `connector`, so `connector-intake.integration.test.ts` (which pins the exact table list there, all forced RLS) gains the two names in the same PR.

## 5. Who writes (two authorities)

The two transports already use separate database roles. LATER-SAFETY-15 makes `connector.intake` refuse machine bindings. The log keeps that split. Both functions are SECURITY DEFINER, owned by `jobguard_migration`, `search_path=pg_catalog`, single overload, and each:

- refuses unless `current_database() = 'jobguard_synthetic_demo'`;
- refuses if `app.lp11_policy_tenant()` is already set to a different tenant (as `connector.intake` does, 0765);
- validates `record` in SQL: `transport` must match the function (`push_webhook`/`push_api` for `note_refusal`, `machine` for `machine_note_refusal`), `reason` in the enum, and only reasons that transport can produce (`AUTHORITY_MISMATCH` and `CAPABILITY_NOT_LISTED` are machine only), `event_id` matches `^fixture:[a-z0-9_-]{1,112}$` or is NULL, `body_sha256` is 64 hex or NULL, `body_bytes` between 0 and the transport limit (16 KiB push, 1 MiB machine) or NULL, no other keys. A bad record raises, and the caller swallows it.

The two functions:

- `connector.note_refusal(binding_id uuid, token text, record jsonb) RETURNS void`, EXECUTE to `jobguard_connector` only. The token must match `connector.binding.token_sha256` (32 to 256 bytes) on a synthetic, fake-endpoint, non-machine binding; otherwise nothing is recorded (silent return). If the binding is revoked or expired, the row is recorded as `CONNECTION_INACTIVE` whatever reason TypeScript sent.
- `connector.machine_note_refusal(c uuid, token text, record jsonb) RETURNS void`, EXECUTE to `jobguard_machine` only. A `connector.machine_connection` row must exist for `c` and the token must match the binding's stored hash; otherwise nothing is recorded. Unlike `connector.machine_authority` it **accepts** revoked, disconnected and expired connections, and records them as `CONNECTION_INACTIVE`.

Tenant scope (LP-11): rev 1 reused the connector input scope, which can't work for an expired binding (`connector.lp11_input_tenant` requires `expires_at > now`) and would widen `input_event`'s write policy if faked. Rev 2 gives the log its **own** scope: an UNLOGGED `control_plane.lp11_connector_refusal_scope(transaction_id xid8, binding_id, tenant_id, PK(transaction_id, binding_id))` and `connector.lp11_refusal_tenant(binding uuid)`, which returns the tenant only for a scope row of the current transaction. The two log tables' write policies use that function, and no policy on `connector.input_event` or `connector.binding` changes. The scope row is deleted before returning.

Both run in their **own** transaction (a separate pool query after the refused one has rolled back), so a refusal's rollback can't take the log row with it. The TypeScript layer never learns why the database refused, so `ConnectorInputError` stays detail-free; the only SQL refinement is `CONNECTION_INACTIVE`, decided from the binding and connection rows alone.

## 6. TypeScript wiring

- New optional interface, beside the frozen ones (not part of the freeze):
  `interface ConnectorRefusalLog { note(bindingId: string, databaseToken: string, record: RefusalRecordV1): Promise<void> }`
  and `interface MachineRefusalLog { note(connectionId: string, token: string, record: RefusalRecordV1): Promise<void> }`.
- `SyntheticConnectorInbound` and `FictionalMachineConnection` take it as an **optional last constructor argument**. Absent means today's behaviour, and every existing caller and test compiles unchanged.
- Each `throw new ConnectorInputError()` site inside `receive` that runs after the credential read records its reason in a local variable. The single `catch` notes it with `await log.note(...).catch(() => undefined)`, then throws `ConnectorInputError` as now. The answer and its code are identical whether logging succeeds, fails or is absent.
- **Push:** recorded once `secrets.read` has returned a binding id and database token: `SIGNATURE_INVALID`, `MALFORMED_BODY`, `SCHEMA_INVALID`, and `INTAKE_REFUSED` when `stage` throws. The second skew check after the read is a race guard and stays unrecorded.
- **Machine:** recorded once `secrets.token(connectionId)` has returned. If `store.authority` throws, the catch notes `INTAKE_REFUSED` and SQL records it as `CONNECTION_INACTIVE` when the connection is inactive and the token matches, or records nothing when the token doesn't match or the connection doesn't exist. Later sites record `AUTHORITY_MISMATCH`, `SIGNATURE_INVALID`, `MALFORMED_BODY`, `SCHEMA_INVALID`, `CAPABILITY_NOT_LISTED` and `INTAKE_REFUSED` (stage).
- Timing: the note is awaited, so a refusal's answer is a little slower than before. That's acceptable for a refused request. It is never awaited on the success path.
- `PostgresConnectorRefusalLog` / `PostgresMachineRefusalLog` call the two functions over the same dedicated pools as intake and staging.

## 7. Rejected inbound delivery reports

- `app.connector_exceptions` gains a finance-only list `inboundRejected`: rows of `connector.input_event` with `kind = 'export_delivery'` and `payload->>'outcome' = 'rejected'`, newest first, 20 rows plus `count` and `more`. Each row carries `namespace`, `eventId`, subject (the export batch reference), revision and received time. `connector.input_event` has no uuid id; its key is `(tenant_id, namespace, event_id)`, and two bindings in one company may share an event id in different namespaces, so **every reference uses `(namespace, event_id)`**.
- Acknowledging one: a **new** routine `app.connector_exception_ack_inbound(p_session uuid, p_command uuid, p_namespace text, p_event_id text, p_reason text)`, EXECUTE to `jobguard_runtime` only, beside the 0793 ack (whose single-uuid shape and `connector-exception-ack.v1` contract stay unchanged). It checks authority first (tenant-wide finance grant, lock key 54), then replay and `COMMAND_CONFLICT` by command id, then that the target exists in the caller's tenant with `kind = 'export_delivery'` and `outcome = 'rejected'`, then `ALREADY_CLEARED`. Its own audit event uses the same hash-only reason rule.
- Storage: the ack table gains nullable `input_namespace text` and `input_event_id text`, with kind `inbound_rejection` allowed by a replaced CHECK (exactly one target shape per kind), a composite FK `(tenant_id, input_namespace, input_event_id)` to `connector.input_event`, and `UNIQUE(tenant_id, input_namespace, input_event_id)`. The `cleared` list returns `{ kind: "inbound_rejection", namespace, eventId }` entries, and the `inboundRejected` `NOT EXISTS` filter matches on both columns.
- Core contract `connector-exception-inbound-ack.v1` for the new routine's input and answer. This is a forward migration in `0795`; 0793 is not edited.

## 8. Read model and screen

- Contract: `connector-exceptions.v2`. `refusedIntake` becomes a list `{ count, more, overflow, rows }`: rows (binding, transport, reason, event id, received time; no body hash on screen) cover the last 7 UTC days, 20 rows; `overflow` is `[{ bindingId, day, reason, count }]` for the same 7 days, at most 20 entries, newest day first, keyed per binding (not summed across bindings). `inboundRejected` is a new list.
- `app.connector_exceptions` is **replaced in place** (same name and argument) and returns v2; v1 is removed from core in the same PR. Its readers today are only the core schema, the db repository, the api application, the web route and page, and their tests (checked), which all move with it. The migfix-7 and plan-entitlement upgrade tests register the replaced body.
- Visibility: `refusedIntake` uses the `sync` gate (owner, tenant-wide admin, as in D6), because it is about connections and not money. `inboundRejected` uses the finance gate, because it is about billed money. A caller without the gate gets `null`, as in D6.
- The page has one "not shown yet" notice today (rejected delivery reports, from #1235); the refused-intake section is new. The notice is replaced by the list. Each refusal reason gets one plain sentence and a next step. For example, `SIGNATURE_INVALID` reads "The sender's signing key doesn't match. Check which key the sender is using." and `INTAKE_REFUSED` reads "JobGuard refused to store this record, usually because the sender reused an event id or revision number. Ask the sender to send the next revision."

## 9. Tests

- **db (real PostgreSQL):**
  - Each reason is recorded with the right tenant from the binding, not the record. A forged tenant or extra key in `record` is refused.
  - The connector role can't call the machine function and the reverse. PUBLIC and runtime can't call either. A push reason on the machine function (and the reverse) is refused.
  - Rows are capped at 200 per day; the overflow counter is exact under 20 concurrent callers.
  - A revoked or expired push binding, and a revoked, disconnected or expired machine connection, with a matching token give `CONNECTION_INACTIVE`. A wrong token or unknown connection records nothing.
  - The refusal scope widens nothing: after a note, `connector.input_event` still refuses a write for an expired binding, and no scope row survives the transaction.
  - Another tenant's rows are never visible. RLS is forced, and runtime has no UPDATE/DELETE.
  - The list gates are applied: supervisor sees null, admin sees refusals but not rejected reports, finance sees rejected reports.
  - `inbound_rejection` ack: two bindings in one company with the same event id in different namespaces clear separately; an accepted delivery report or a work order can't be acked; replay, conflict and already-cleared are covered.
  - `connector-intake.integration.test.ts` lists the two new `connector` tables. Proof JSON for 0795, migfix-7 / plan-entitlement body registration for the replaced `app.connector_exceptions`, `later-empty-tables` and the purchase-order-audit skip list are updated.
- **api:** for every reason, the answer is byte-identical with the log present, absent or throwing. The A4c freeze test passes unedited, and `stage` is still called with the frozen arguments. Pre-auth refusals (byte limit, clock skew, header shape, before the credential read) call no log, and `inbound.test.ts`'s "no secret read on clock skew" assertion stays unedited.
- **web:** route and page tests for v2; the ENT-D6 browser journey extended with the two lists and the axe and keyboard checks.

## 10. Decisions (builder; Ben wants builders to decide)

1. **Unauthenticated noise is not recorded.** Without a server-side binding and its own secret there is no safe tenant to file it under, and nothing is read from secret storage just to log.
2. **No body is ever stored**, only a hash and length after signature verification. That gives operators enough to match a resend without holding content.
3. **The cap is 200 rows per day plus exact overflow counts** (shown for 7 days). It is enough to explain a bad day without letting a sender fill the table.
4. **Only `CONNECTION_INACTIVE` is refined in SQL.** Reuse reasons are folded into `INTAKE_REFUSED` because they can't be told apart without the body.
5. **Rejected delivery reports can be acknowledged** in D6b rather than shown read-only, so the Done-when ("explain and clear") is met for them too, through a new routine keyed by `(namespace, event_id)`.
6. **The log has its own LP-11 scope**, so logging an expired binding never widens the input write policy.

## 11. Review route

RED (tenant isolation, a new definer, money-adjacent list): Neon plan check on this document, then the build PR gets the rule-29 pre-review, then desktop Codex.
