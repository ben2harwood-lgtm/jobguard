# Connector intake freeze v1 (EP-A4c)

Status: FROZEN on 4 December 2026 for Enterprise R1 connector work (D3, D4, D5 and D6).
Connector builders can build against everything listed here without waiting for further intake changes.
The freeze changes no behaviour. It records the interface that is already on main, and adds tests that fail if any part of it changes.

## What is frozen

| Part | Where | Frozen as |
|---|---|---|
| Inbound event | `connectorInputV1` in `apps/api/src/connectors/inbound.ts` | `connector-input.v1`: `eventId`, `subject` and the `fixture:` reference syntax, a positive integer `revision`, and exactly four kinds. `work_order` and `materials_issue` carry `document`; `billing_status` carries `status` (`billed`, `paid` or `reversed`); `export_delivery` carries `outcome` (`received` or `rejected`). Strict: any other field is refused. |
| Receipt | `connectorReceiptV1` | `connector-receipt.v1`: `eventId`, `state: "staged"`, `domainEffects: 0`. |
| Refusal | `ConnectorInputError` | One code, `CONNECTOR_INPUT_REFUSED`, with no detail. |
| Signed push (webhook and API push) | `SyntheticConnectorInbound.receive` | HMAC-SHA256, lowercase hex, over `connector-signature.v1\n<channel>\n<keyId>\n<bindingId>\n<timestamp>\n` followed by the raw body. 16,384-byte limit and ±300 s skew. |
| SFTP staging | `sftpStageDescriptorV1` in `sftp.stage.ts` | `sftp-stage-descriptor.v1`: `subject`, `revision`, `document`. |
| Machine intake | `machineRequestV1`, `machineAuthorityV1`, `machineSigningBytes` in `machine.ts` | `POST /connectors/machine/intake`, 1 MiB limit, `connector-machine-signature.v1` headers, the eleven signed lines (version, method, path, connection, tenant, environment, contract, key, timestamp, nonce, body SHA-256), and the authority shape. |
| Adapter seam | `ConnectorIntake.stage(bindingId, databaseToken, input)` and `ConnectorSecretStore.read(ref)` | The TypeScript signatures, which `tsc` holds. |
| SQL | migrations | `connector.intake(binding_id uuid, token text, input jsonb) RETURNS jsonb`, executable only by `jobguard_connector`. `connector.machine_stage(c uuid, token text, expected jsonb, key_ref text, nonce text, stamp bigint, input jsonb) RETURNS jsonb`, executable only by `jobguard_machine`. Bodies may change; signatures, grantees and the absence of other overloads may not. |

The exact shapes are stored in `apps/api/src/connectors/connector-intake-freeze-v1.json`.
`apps/api/src/connectors/intake-freeze.test.ts` compares the live schemas (as JSON Schema), limits and signing recipes with that file.
It also signs a request with the stored recipe, checks that it is accepted, and checks that a reordered recipe or the wrong channel is refused.
`packages/db/test/connector-intake-freeze.test.ts` checks the SQL signatures and grants in every migration.

## Change rule

- Do not edit the v1 fixture to make a failing freeze test pass.
- A new kind, field, status or limit is a new version (`connector-input.v2` and so on), added beside v1 with its own fixture. v1 keeps being accepted until a separately reviewed retirement.
- Fixes inside a function body, tighter validation that the v1 fixture still describes, and better error handling do not need a new version.

## What is not frozen (still held)

This freeze does not settle anything that `connector-capabilities-v1.md` lists as HELD. That includes real machine authentication and provisioning (Q2 and Q3), the production signing and rotation profile (Q4), a real SFTP stack (Q5), work-order scope (Q7) and any real endpoint (G5).
Promotion from staged facts into work orders, billing or materials keeps its own contracts (`connector-billing-status-v1.md`, `connector-export-delivery-v1.md`).
Staging is never approval, pricing, origin assignment or statement access.
