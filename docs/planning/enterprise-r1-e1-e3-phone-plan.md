# Enterprise R1 E1–E3: phone build, durable queue, resumable evidence (plan rev 1)

Status: PLAN for review, 6 December 2026. Synthetic data only. Physical-device proof (E4–E6, gate G3) stays held for Ben's devices; nothing here claims it.
Inputs: Enterprise R1 plan rows E1–E3; A4b phone interface freeze (#1201); H1 shared scenario steps 2 and 12 (#1200).

## 1. What already exists (main, 6 Dec)

| Plan row | Done today | Where |
|---|---|---|
| E1 native build | Expo 54 / RN 0.81 dev-client app; SQLCipher store; secure-store keys per partition; synthetic auth lifecycle (exchange, resume, reconnect, refresh, switch, logout). The composition is dark: transports are injected only by a synthetic composition. | `apps/mobile/App.tsx`, `src/composition.ts`, `src/lifecycle.ts`, `src/native-store.ts` |
| E2 durable queue | Many-item encrypted queue with exact identity, payload hash and revision; lost-response replay; terminal conflicts kept; partition invalidation blocks late replies; restore after restart. Server: `/offline/uploads` (small-builder practice principal only) re-checks membership on every replay. | `src/durable-queue.ts`, `src/sync.ts`, `apps/api/src/offline-upload.*` |
| E3 resumable evidence | Chunked begin/status/append/finalize with client SHA-256, server offset as truth, checkpoint after each step, conflict on any changed metadata, finalize replay after interruption. Server: `ResumableEvidenceService` + `NativeCaptureUploadApplication`. | `src/capture-upload.ts`, `packages/db/src/resumable-evidence.ts`, `apps/api/src/native-capture-upload.application.ts` |

## 2. Gaps (the work)

1. **G1 no HTTP route for native evidence.** `NativeCaptureUploadApplication` is not registered on any controller, so the phone's `transfer()` has nowhere to go outside tests. Add one dark route (`POST /native/captures`, synthetic only, `enabled` from an explicit env flag, Origin and credentials handled as `/offline/uploads` does), with route tests for disabled mode (403 before any pool use), wrong company (NOT_FOUND, same as unknown upload) and replay.
2. **G2 the phone cannot learn the extra's scope item.** H1 step 2 binds each upload to the scope item of the extra the note created. The contractor note route answers `site-extra-logged.v1` with `extraId` only, and `offline-upload-result.v1` is frozen by A4b. Add a read: `GET /contractor/jobs/:jobId/site-extras/by-command/:commandId` → `{ extraId, scopeItemId }`, job-cover gated, NOT_FOUND alike for unknown command, other job, other company and removed cover. The phone calls it after an acknowledged note and only then begins attachments (`scopeItemId` stays null until resolved; no upload begins with a guessed id). No frozen schema changes.
3. **G3 one principal model on the phone.** Contractor notes use the contractor practice session; `/offline/uploads` takes the small-builder practice principal; the native evidence path checks tenant membership roles (`auth-provider.ts` `roles`, no `supervisor`) and then `contractor_job_allowed(...,'extra.log',...)`. Record per transport which principal it accepts, and make the native evidence path accept the contractor practice principal (including C4 code-signed operatives) through the same job-cover check. Supervisor phone uploads then follow from the contractor grant, which is what H1 step 12 needs. This touches session handling, so it is RED (rule-29 pre-review + desktop Codex).
4. **G4 queue proof at composition level.** Unit tests cover each class. Add one composition test (fake transports, real `WorkspaceDocument` over the test store): queue a note offline, kill and reopen, reconnect, note acknowledged, scope item resolved (G2), two photos and a voice note resume from mid-chunk after a second restart, finalize returns matching SHA-256, and a revoked authority between restarts leaves the queue intact but unsent. This is the E2/E3 "survives restart and loss of signal" and "matching checksums" evidence the plan asks for, short of a device.
5. **G5 runtime wiring list.** Record the API ingress the pilot phone needs (notes, assigned jobs, `/offline/uploads`, `/native/captures`, G2 read) in the pilot ingress list (C4 follow-up), each still refusing outside `synthetic_demo`.

## 3. Order and pieces

One PR each, no stacking, after #1201 lands:
- **E-a** (G2 read + phone resolution step): routine API + mobile; Neon.
- **E-b** (G1 route + G3 principal): RED; pre-review then desktop Codex.
- **E-c** (G4 composition test + G5 list): test/docs; Neon.

No migration is expected. If G2 needs a definer to read `scope_item_id` under LP-11, it takes the next free main number from the register.

## 4. Out of scope

Device installs, OS update proof, supported-device list (E5), physical-device journeys (E4, E6), offline time limit and cache encryption decisions (E4), real customer data. The app keeps its HELD banner.
