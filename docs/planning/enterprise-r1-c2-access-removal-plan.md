# Enterprise R1 C2: removing access with sessions and queued work open (plan, rev 1)

**Piece:** C2 in `ENTERPRISE-R1-PLAN.md` workstream C. **Build needs:** A4a (authority freeze, #1198). **Full pass needs:** E2 for the phone case.
**Done when (plan text):** the enforcement point and maximum delay are defined and tested.
**Classification:** RED (sign-in, sessions, privileges). Synthetic only; no gate opens. Mostly tests plus one small worker fix.

## 1. The question C2 answers

When a company removes a person's access, how long can that person keep acting, and through which door? R1 needs one table that answers this for every way a person can act, and a test for each row.

There are three ways access is removed today:
- **SCIM deactivation** (`identity.scim_deactivate`, ENT-10a2). It sets `app.membership.revoked_at`, revokes that company's SSO-bound sessions, and adds `app.role_grant_revocation` rows, all at one time `T`.
- **Contractor membership revoke.** It writes `app.contractor_membership_revocation`. Since 0765, `identity.current_memberships`, `app.contractor_member_active` and the worker author check all read this table, so the old FIX-LATER in `scim-deactivation-v1.md` is closed. The plan records this and a test pins it.
- **Grant revocation** (`app.role_grant_revocation`) and **membership expiry** (`expires_at`).

"Automatic provisioning selected" means the company has a SCIM connection. Without one, removal is the contractor revoke, and practice sessions expire after at most 7 days. C2 does not shorten that lifetime. It proves that the revoke takes effect on the next request even though the session is still unexpired.

## 2. Enforcement points and maximum delay

The rule is the one ENT-10a2 already states: **a check that starts after the removal commits refuses**. A request whose checks finished before the commit may complete. So the maximum delay is "the request already in flight", and nothing is cached across requests.

| Door | Enforcement point (today) | Max delay | Test in C2 |
|---|---|---|---|
| Open browser tab, contractor practice session (`jg_session`) | `app.contractor_session` → `lp6d_contractor_session_identity` / `contractor_member_active` on every request | next request | revoke while the session is unexpired; next list/read/write refuses (each removal kind) |
| Open browser tab, SSO-bound identity session | `PersistedAuthProvider.authenticate` → `sso_session_scope` → `contractor_member_active`; SCIM also sets `session.revoked_at` | next request | SCIM deactivation; next request 401/refused |
| Emailed-code sign-in again | `sso_code_signin_allowed` → `current_memberships` | next sign-in | revoked membership lists nothing for that company |
| Provider sign-in again | `sso_complete` → `contractor_member_active` | next sign-in | `MEMBERSHIP_REVOKED` |
| Operative access code (C4, #1213) | redeem and session checks read membership + revocation | next redeem / request | after #1213 lands: revoke, then redeem and session refuse |
| Queued outbound action (outbox) | worker claim: `app.lp10_action_author` requires an unrevoked, unexpired, not contractor-revoked author; `contractor_membership_revocation` cancels with `AUTHORIZATION_REVOKED` | next claim | see §3 |
| Background check by connection (`identity.sso_action_allowed`) | session revoked/expired + `contractor_allowed` at call time | next call | SCIM deactivation flips it to false |
| Phone (native, queued offline commands) | not built (M3) | — | **E2**, out of C2 |

## 3. The one gap found: queued work from a SCIM-removed author

At the worker claim, a `contractor_membership_revocation` cancels the action at once and records `authorization_revoked`. A SCIM removal sets `membership.revoked_at` instead. `lp10_action_author` then returns NULL, so the action is **never delivered** (which is safe), but it stays `pending` until its authorization expires. Only then is it cancelled, and only then does D6 list it.

This is not a leak. It does make the delay before the office sees it unbounded by C2's own rule.

**Fix (one migration, number claimed when building):** at claim, cancel with `AUTHORIZATION_REVOKED` and the same audit when the authorizing membership has `revoked_at` set or has expired. This is the same branch that today handles the contractor revocation. `extra.client_approval_request.send` keeps its own issuer-authority path (`lp6d_outbox_issuer_authority`), unchanged. No other worker behaviour changes. The replaced routine body goes in the migfix-7 and plan-entitlement-lifecycle upgrade lists.

## 4. Tests (all synthetic, real PostgreSQL)

One file, `packages/db/test/access-removal.integration.test.ts`. Each removal kind runs against each door in §2 that exists today, with these cases:
- the session is still unexpired after the removal;
- the next request refuses with the door's existing code, and nothing is written;
- a read that started before the commit may finish. This is shown with two connections: one is held open after its checks, the removal commits, and the held request commits. The next request refuses.
- a queued action from the removed author is cancelled at the next claim with `authorization_revoked` (the §3 fix), and from a contractor-revoked author as today;
- another company's sessions and actions are untouched.

The api and web route tests already cover each status mapping. C2 adds no new route.

## 5. Docs

- `docs/contracts/access-removal-v1.md`: the §2 table as the contract, plus the stated limit (in-flight request, 7-day practice sessions without SCIM, phone in E2).
- Update the FIX-LATER line in `scim-deactivation-v1.md` to "closed by 0765; pinned by C2".

## 6. Out of scope

- shortening session lifetimes, or pushing a logout to open tabs (a later UI nicety; the next request already refuses);
- reactivation (HELD in ENT-10a2);
- phone and offline queues (E2/E4);
- real provider SCIM (HELD).

## 7. Decisions (builder; Ben wants builders to decide)

1. **Zero grace beyond the in-flight request.** This keeps ENT-10a2's rule, so C2 adds no timer.
2. **Cancel, don't park, queued work from a removed author.** The work can never run, so it is cancelled straight away, the office sees it, and anything still needed is approved again by someone with access.
3. **No new session lifetime.** Seven days stays for practice sessions. With SCIM, removal is immediate anyway.
