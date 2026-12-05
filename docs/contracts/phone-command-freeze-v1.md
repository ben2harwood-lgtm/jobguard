# Phone command and evidence freeze v1 (EP-A4b)

Status: FROZEN on 5 December 2026 for JobGuard Enterprise R1 mobile work (E1 native build and the phone pieces that follow it).
Mobile builders can build against everything listed here without waiting for further interface changes.
The freeze changes no behaviour. It records the interface already on main and adds tests that fail if any part of it changes. The only code changes export the existing evidence-wire schemas from `apps/mobile/src/capture-upload.ts` as `nativeCaptureWireV1`, and the server's existing request schema from `apps/api/src/native-capture-upload.application.ts` as `nativeCaptureRequestV1`.

## What is frozen

| Part | Where | Frozen as |
|---|---|---|
| Offline intent | `offlineIntentV1`, `offlineClientMetadataV1` (`packages/core/src/offline-contract.ts`) | `offline-intent.v1` and its client metadata, as JSON Schema. |
| Offline policy | `offlinePolicyV1` | The three classes, the empty field-merge allowlist, the one offline operation (`log-site-extra.v1`, append-only), the validated-command requirements and the result versions. |
| Queued upload | `offlineUploadV1`, `offlineUploadResultV1` (`offline-upload-contract.ts`) | `offline-upload.v1` with its three body kinds (`log-site-extra.v1`, `job-work-state-command.v1`, `offline-commercial-intent.v1`), and `offline-upload-result.v1` with its four states and fourteen codes. |
| Site extra command | `logSiteExtraV1`, `logSiteExtraV2`, `siteExtraLoggedV1`, `siteExtraFailureV1` (`site-extra.ts`) | The command, the logged reply and the failure reply. |
| Offline capture item | `offlineCaptureItemV1`, `offlineCaptureStatusV1` (`offline-capture.ts`) | The on-device evidence item and its five statuses. |
| Evidence upload wire | `nativeCaptureWireV1` (`apps/mobile/src/capture-upload.ts`) | `native-capture-upload.v1` input; the begin, status (`resumable-evidence.v1`), append, finalize and refusal replies; a 32,768-byte chunk size. |
| Evidence upload requests | `NativeCaptureUpload.transfer` | One full upload sends, in order, `begin` (scope item, client SHA-256, capture time, byte length, content type, requested expiry), `status`, `append` (offset and bytes) and `finalize` (command id). Each request carries `version`, `uploadId`, `jobId` and `action`, and never a tenant or actor. |
| Local routes | `localApi`, `localSmallBuilderQueue` (`apps/mobile/src/local-api.ts`) | `GET contractor/site/jobs`; `POST contractor/jobs/<jobId>/site-extras` with the bare `log-site-extra.v1` body; `POST offline/uploads` with the whole `offline-upload.v1` envelope (small-builder only). Both POSTs send `Content-Type: application/json` and `Origin: http://localhost:3000`. |

The core shapes are stored in `packages/core/src/phone-command-freeze-v1.json` and checked by `packages/core/src/phone-command-freeze.test.ts`. That test also runs a known-good command and reply through the live schemas.
The phone wire is stored in `apps/mobile/src/phone-wire-freeze-v1.json` and checked by `apps/mobile/src/phone-wire-freeze.test.ts`. That test runs a full upload and each local route through recording doubles and compares every request (including `redirect: "error"` and `cache: "no-store"`) with the fixture.
`apps/api/src/native-capture-wire-freeze.test.ts` parses the frozen upload requests through the server's own request schema (`nativeCaptureRequestV1`), so a server-side change that would break phones fails too.

## Change rule

- Do not edit a v1 fixture to make a failing freeze test pass.
- A new command, field, reply, status, route or chunk size is a new version (`phone-command-freeze.v2` and so on), added beside v1 with its own fixture. v1 keeps being accepted until a separately reviewed retirement.
- Fixes inside a function, tighter validation that the v1 fixture still describes, and better error handling need no new version.

## What is not frozen

- The phone's sign-in and session transport (C4 and C2 own them). The injected request owns credentials.
- The server side of evidence upload, beyond the replies above.
- The screens, the local database layout and the voice processing queue.
