# Enterprise R1 C4c: site photo evidence for a company with real sign-in (plan rev 1)

Status: plan for check. Synthetic only (`synthetic_demo`); no real images, no real external actions.

## 1. Why

`/site/extra` attaches its photo through `POST /api/northside/photo`. That route takes the Northside demo actor
(`demoActor()` / `demoContext()`) and refuses without `northsideRun(...)`, so it works only for the made-up
Northside company. An operative signed in for any other company (C4 code-signed, C4b site session) sees their
assigned jobs but cannot attach a photo, and `log-site-extra.v4` / `log-sor-site-extra.v2` both require
`photoEvidenceId`. So that operative cannot log an extra in the browser (C4b plan section 1 and item 4).

What is NOT Northside-specific (checked on main):

- The bytes table `app.synthetic_evidence_original` (0025) is plain tenant RLS for `jobguard_runtime`
  (SELECT, INSERT); `NorthsidePhotoStorage.forTenant(pool, context, jobId)` writes there under any verified
  tenant context.
- `EvidenceService.beginUpload` / `finalize` take a `VerifiedTenantContext`, not a Northside run.
- The site-extra log path (`SiteExtraApplication.log`) already resolves the caller from the persisted session
  (`workOrderPrincipalV1` -> `ContractorRepository.resolveSession` -> `requireSiteOrigin`), and the web routes
  call it in process through `workspaceApplication()` with the `jg_session` cookie.

## 2. The piece

1. **API application method** `SiteExtraApplication.attachPracticePhoto(principal, jobId, raw)`:
   - Mode first: `assertSiteExtraMode()` (403 `MODE_FORBIDDEN` outside `synthetic_demo`), before any pool use.
   - Body `site-photo-request.v1`: `{ version, jobId, description, note, sorCode? }`, strict (same text rules
     as the log bodies, so the returned `shownContentSha256` matches what the log recomputes).
   - Principal: exactly the log's resolver (`workOrderPrincipalV1`, `resolveSession`, `requireSiteOrigin`). Gate inside the tenant
     transaction with the same predicate the operative log uses for the job (`contractor_member_active` and
     `contractor_job_assigned` for operatives; `contractor_job_allowed(member,'extra.log',job)` otherwise).
     Unknown job, other company and removed cover all answer `NOT_FOUND` alike.
   - Evidence: `practicePng()` moves from the web lib into `@jobguard/core` (pure bytes + sha256), then
     `EvidenceService(pool, NorthsidePhotoStorage.forTenant(...))` begin + finalize as the Northside route
     does today, `evidenceType: "site_photo"`, `scopeItemId: null`, lifetime from a constant (no Northside
     settings).
   - Reply `site-photo.v1`: `{ version, environment, realExternalActions: 0, photoEvidenceId, photoSha256,
     shownContentSha256 }` (same fields as `northside-photo.v1`, new name so the two never mix).
2. **Web route** `POST /api/contractor/jobs/[id]/site-photo`: `requireOrigin`, then
   `workspaceApplication().siteExtras.attachPracticePhoto(...)`, failures through `sorSiteExtraHttpFailure`.
3. **Page**: `/site/extra` calls the contractor route when the signed-in session is not the Northside demo
   actor (the page already knows which list it loaded); the Northside path is unchanged.
4. **Separation registry**: the new contractor route verb gets its entry in
   `apps/api/src/contractor/separation-registry.test.ts` (company + scope proof).

## 3. Tests

- db/api: an operative in a non-Northside synthetic company attaches a photo, then logs `log-site-extra.v4`
  with it (end to end through the application); another company's job and an unassigned job both get
  `NOT_FOUND` and write no evidence row; outside `synthetic_demo` refuses before the pool is touched; a removed
  membership refuses.
- web: route test (origin refused, mode refused, success shape); `site-extra.test.tsx` picks the contractor
  route for a non-Northside session.
- e2e (mocked transport): the C4b journey continues to "photo attached" and "extra logged", axe + keyboard.

## 4. Risk and review

Writes evidence under a contractor session for a new company class, so it is RED (sessions + tenant
isolation): rule-29 pre-review, then desktop Codex. No migration expected (existing table, existing grants).
If the operative gate needs a definer under LP-11, it takes the next free main number and says so.

## 5. Out of scope

- The operative's own "my extras" list on `/site/extra` still reads `/api/northside/extras` (Northside only).
  A contractor-session list is a separate follow-up (C4d), recorded in the C4 follow-ups.
- Real camera images (that is the phone's native capture path, E-b).

Order: build after C4b (needs the redeemed operative's site session) and E-b land.
