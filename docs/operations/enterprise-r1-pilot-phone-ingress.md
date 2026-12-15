# Enterprise R1 pilot phone: API ingress list (E1–E3 plan G5)

Status: synthetic only. This lists every API route the contractor pilot phone calls, so the pilot's ingress
(proxy, firewall or tunnel) allows exactly these and nothing else. Every route below refuses outside
`synthetic_demo`; none of them is a production capability.

| # | Route | Phone caller | Principal | Outside `synthetic_demo` |
|---|---|---|---|---|
| 1 | `GET /contractor/site/jobs` | `localApi().assignedJobs` | contractor practice session | `MODE_FORBIDDEN` |
| 2 | `POST /contractor/jobs/:jobId/site-extras` | `localApi().upload` (queued site note) | contractor practice session, `Origin` checked | `MODE_FORBIDDEN` |
| 3 | `GET /contractor/jobs/:jobId/site-extras/by-command/:commandId` | `localSiteExtraLookup` (G2: note → scope item) | contractor practice session, job cover re-checked | `MODE_FORBIDDEN` |
| 4 | `POST /native/captures` | `localNativeCaptures` (G1: begin / status / append / finalize, `bytesBase64` ≤ 32 KiB) | contractor practice session (incl. C4 code-signed operatives), job cover re-checked on every step | `403 MODE_FORBIDDEN` before any database use; also needs `JOBGUARD_NATIVE_CAPTURE_ENABLED=true` |

Not on the list:

- `POST /offline/uploads`: the small-builder practice principal only. The contractor phone never calls it
  (`localSmallBuilderQueue` refuses a contractor note before any request).
- Office and supervisor web routes: the phone does not call them.

Pending (C4 follow-up): the operative access-code redeem route, once it is exposed through Nest and OpenAPI,
joins this list as row 5.

Proof:

- Phone transports: `apps/mobile/src/local-api.ts`; each refuses a non-local base (`LOCAL_API_ONLY`).
- Restart, lost signal, revoked authority and matching checksums across all four routes:
  `apps/mobile/src/composition-restart.test.ts`.
