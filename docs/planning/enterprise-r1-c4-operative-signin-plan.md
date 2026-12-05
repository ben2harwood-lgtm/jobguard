# C4 — Controlled sign-in for operatives with no company email (packet rev 2, 5 Dec 2026)

Owner: second Enterprise builder ("Speed up JobGuard Enterprise pilot build"). Branch `claude/ep-c4-41auxy`, migration **0792** (reserved). RED: identity.
Rev 2 answers the desktop Codex plan check (PLAN NEEDS CHANGES, 7 P1 / 3 P2; ~/Claude/Projects/review-scratch/plan-c4/result.md on the Mac).

## Done when (ENTERPRISE-R1-PLAN C4)
Works under the contractor owner's control and can be revoked. Builds on A4a (#1198).

## Decisions (coordinator, revised after Codex)
- **Issuer authority: owner only** for the pilot (matches 0763 member administration). Every C4 routine (add, issue, cancel, sign-out-everywhere) checks the bound actor's membership `role='owner'` under the tenant lock; there is no admin path. Tests: admin, estimator, foreman, finance, read_only and operative are each refused. Admin is a later decision.
- **Code life 30 minutes** by default (owner reads it to the operative on site). Single use.
- **Refused in SSO-required tenants and tenants with an active SCIM connection.** The owner is told before onboarding (the add screen shows the refusal reason before any code is made).

## Scope (narrowed)
In: owner adds an email-less operative, issues/cancels/reissues a one-time code, operative redeems it in the phone browser for a fresh server-side session, owner removes the operative or signs them out everywhere (lost device).
**Deferred and DB-refused in v1:** attaching an email to a code-only operative, self-service recovery, more than one company, any role other than operative, native-app (Expo) token families. Recovery in v1 = owner signs out everywhere and reissues a code.

## 1. Authority by ID, per-caller decisions (P1-1)
Email never decides authority. `identity.current_memberships` changes INNER JOIN `identity.user_email` to LEFT JOIN; `email` becomes nullable. Note: email-less users already exist (synthetic practice workers: `app.practice_worker_switch_decision` tests `NOT EXISTS user_email`).

Live routines that read memberships or `user_email`, with the decision for code-only operatives (each gets a test with **two** email-less operatives in the same tenant, plus one in another tenant):

| Routine (latest migration) | Decision |
|---|---|
| identity.current_memberships (0765) | LEFT JOIN; returns code-only operative with email NULL. Test both operatives listed, keyed by id. |
| identity.sso_session_memberships / lp11_sso_session_memberships (0765) | Pass email NULL through; key by membership id. Test. |
| app.lp6_session_authority (0765) | Include: authority by session→user→membership id. Test both operatives get only their own membership. |
| app.mon9_session (0749) | Include, by id. Test. |
| app.lp6d_contractor_session_identity (0749) | Practice/contractor session path; by id; no email use. Test unaffected. |
| app.customer_portal_issuer (0775) | Exclude: role operative is never an issuer. Test refused. |
| app.linked_practice_parent (0765) | Exclude: code-only users cannot link a practice. Test refused. |
| app.practice_company_made_up / practice_company_refuse_sign_in (0165), app.practice_worker_switch_decision (0548) | Synthetic practice only; code-only rows carry a marker table, never match these fixtures. Test unaffected. |
| identity.emergency_owner, identity.dark_emergency, identity.sso_emergency_use (0765) | Owner-only; a code-only user can never be owner (DB-enforced, §3). Test refused. |
| identity.lp11_invitation_sso_state (0772), identity.invite_member | Owner-only; unaffected. Inviting an email always creates/links an email user, never a code-only user. Test. |
| identity.lp11_sso_code_signin_allowed, identity.provision_verified_challenge (0765) | Email-code paths; a code-only user has no email row and the trigger in §3 refuses ever adding one. Test. |
| identity.lp11_sso_required_refusal_target (0765) | Refusal auditing; unaffected. |
| identity.sso_complete, identity.oidc_link (0347), identity.scim2_machine, identity.sso_required_detail (0143) | SSO/SCIM paths match by email or subject; code-only users never match, and codes are refused while SSO/SCIM is on (§5). Test. |

TS: `ActiveMembership.email: string | null`; the PR lists every TS reader of membership email with its decision (display name fallback, never an authority input).

## 2. Roster, dedupe, invitation, recovery outcomes (P1-2)
- Roster: code-only operatives show name + "phone code" badge, no email, last sign-in, open-code state.
- Dedupe: display names are not unique; adding a name that matches an active operative shows the existing one and needs an explicit "add another".
- Invitation: inviting an email never merges with a code-only operative (owner removes the code-only one if they later get email). Documented.
- Recovery: owner only (sign out everywhere + reissue). Email attach deferred; DB trigger refuses `identity.user_email` insert for a code-only user, so no attach without the later proof-of-control flow.

## 3. DB-level invariants and binding (P1-3)
- `identity.code_only_user(user_id PK, tenant_id, membership_id, created_at)`, FK `(tenant_id,membership_id,user_id)` → `app.membership(tenant_id,id,identity_user_id)`. PK on user_id ⇒ single tenant.
- Triggers: refuse `app.membership` role ≠ 'operative' (insert/update) for a code-only membership; refuse a second `identity.membership_locator` row for a code-only user; refuse `identity.user_email` insert for a code-only user. `identity.member_change_role` refuses code-only targets.
- `identity.operative_access_code(id, tenant_id, membership_id, user_id, selector UNIQUE, digest char(64), key_version smallint, issued_by, issued_at, expires_at, attempts 0..5, consumed_at, revoked_at, revoke_reason)`, FK `(tenant_id,membership_id,user_id)` → `identity.code_only_user` composite. Code, membership, user and tenant are bound in one FK; redeem mints a session only for that user.

## 4. One lock order and race tests (P1-4)
Every writer takes: (1) `pg_advisory_xact_lock(hashtextextended(tenant,54))` (the existing contractor-revocation/member-admin key), (2) target `app.membership` FOR UPDATE, (3) code row FOR UPDATE. Applies to add, issue, cancel, redeem, sign-out-everywhere, `member_remove`, `member_change_role`, and SSO-required/SCIM enable. Redeem is anonymous: unlocked selector→tenant lookup, take the tenant lock, re-read FOR UPDATE and refuse if anything changed.
Two-connection race tests: redeem vs member_remove, redeem vs cancel, redeem vs reissue, redeem vs SSO enable, two concurrent redeems of one code (exactly one session).

## 5. SSO/SCIM covers every step (P1-5)
- Refused: add-with-code, issue, redeem (session mint). Code sessions have no refresh (fixed life, §6).
- `identity.session` gains `auth_method` ('email_code' | 'sso' | 'operative_code' | NULL for rows before 0792) and `source_code_id` (FK to the code, NULL otherwise).
- Enabling SSO-required or a SCIM connection for a tenant, in the same transaction and lock order, revokes open codes (`revoke_reason='sso_enabled'`) and every live `operative_code` session for that tenant. Test.

## 6. Revocation delay and lost device (P1-6)
- Code sessions are server-side `identity.session` rows checked in the database on every request (revoked_at, expiry, membership active, contractor revocation). **Maximum delay: zero for the next request**; a request already past the authority check finishes. Life 12 hours (a shift), no refresh.
- No native-app tokens in v1 (the Expo app keeps its existing sign-in); phone use is the web app. Native token families are C2/E2 work, recorded LATER.
- Lost device: `identity.operative_sign_out_everywhere(owner)` revokes all of that operative's sessions and open codes, keeps the membership. `member_remove` also revokes codes and sessions for code-only users.

## 7. Code handling (P1-7)
- Code = selector (8 chars) + secret (12 chars), Crockford base32, shown **once** in the owner's POST response (`Cache-Control: no-store`), never in a URL, query string or log; a logger redaction test covers the request and response bodies of both routes.
- Redeem is a POST body, origin-checked; it mints a fresh session and revokes any session already in that browser (no fixation), CSRF token new.

## P2s
- Uniform responses: unknown selector, wrong secret, expired, used, cancelled, locked, SSO tenant, removed member all return the same `INVALID_CODE` after the same HMAC work. The attempt counter is RETURNED, not raised, so it commits.
- Lockout is per code (5 attempts) and per IP (10 per 10 min) in a **separate** redeem window, no shared global cap, so it cannot deny the email sign-in or act as a global outage lever; the owner can always reissue.
- "Open code" = `consumed_at IS NULL AND revoked_at IS NULL`; partial unique index (one open code per membership); issuing revokes the previous (`superseded`); expiry/lockout are checked at redeem.
- Selector collision: retry up to 3 times on unique violation.
- HMAC key versioned: `key_version` column, key 1 = AUTH_CODE_SECRET-derived `operative-code.v1`; verify with the row's version.
- Trace: `security_event` gains `operative.added`, `operative_code.issued`, `operative_code.cancelled`, `operative_code.redeemed`, `operative.signed_out_everywhere`; `session.source_code_id` links session to code; audit seal via `app.lp4_seal_audit` for owner actions.

## Surfaces
apps/api/src/auth: `operative-access.v1` contracts + application; Next server routes `/api/identity/operatives` (add, issue, cancel, sign-out-everywhere; owner session + CSRF) and `/api/identity/operative-redeem` (anonymous, origin + rate limit); watchdog classes for the new mutation routes; C5 separation-registry rows; owner roster section and phone redeem page in apps/web. A4a freeze unchanged.

## Tests (summary)
db integration: invariants/triggers, every row of §1, race tests §4, SSO/SCIM kill §5, revocation §6, uniform refusals and committed counters, cross-tenant issue/redeem refused, every non-owner role (admin included) refused, 30-minute expiry enforced. api: contracts, redaction, no-store. web: roster + redeem screens.
