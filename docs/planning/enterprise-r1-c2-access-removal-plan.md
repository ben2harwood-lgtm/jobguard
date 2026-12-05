# Enterprise R1 C2: removing access with sessions and queued work open (plan, rev 2)

**Piece:** C2 in `ENTERPRISE-R1-PLAN.md` workstream C. **Build needs:** A4a (authority freeze, #1198). **Full pass needs:** E2 for the phone case.
**Done when (plan text):** the enforcement point and maximum delay are defined and tested.
**Classification:** RED (sign-in, sessions, privileges). Synthetic only; no gate opens. Mostly tests plus one worker-claim change.

**Rev 2 changes (Neon @ 772ecba2):**
- §2 now includes the ordinary emailed-code session (left unrevoked by design, refused per company), client approver links and sessions, and the emergency doors. It also corrects the emailed-code sign-in row: sign-in succeeds, and the company is then absent from the memberships list.
- §3 describes today's claim exactly. A removed author's or revoked/expired authorization's action stays `pending` **for ever**, not until expiry, because the author check returns before the expiry check. A `retryable` client-approval send loses authority only after its backoff. The fix runs every removal check before the backoff and before the author lookup. It names the existing tests that change on purpose and the migration proof.
- §1 adds `identity.member_remove` and the dark-emergency `revoke_member`, and corrects which migrations first read the contractor revocation.

## 1. The question C2 answers

When a company removes a person's access, how long can that person keep acting, and through which door? R1 needs one table that answers this for every way a person can act, and a test for each row.

There are three ways access is removed today:
- **SCIM deactivation** (`identity.scim_deactivate`, ENT-10a2). It sets `app.membership.revoked_at`, revokes that company's SSO-bound sessions, and adds `app.role_grant_revocation` rows, all at one time `T`.
- **Member removal** by an owner (`identity.member_remove`, `POST /auth/members/commands`) and the dark-emergency `revoke_member` (`identity.dark_emergency`). Both set `app.membership.revoked_at`.
- **Contractor membership revoke.** It writes `app.contractor_membership_revocation`. `app.contractor_member_active` has read it since 0054, `identity.current_memberships` since 0150 (MIGFIX-1), and the worker author check since 0761, and 0765 kept all three. So the old FIX-LATER in `scim-deactivation-v1.md` is already closed. The plan records this and a test pins it.
- **Grant revocation** (`app.role_grant_revocation`). This leaves the session valid. Each command or query refuses in `contractor_allowed` / `xa_covers` for the revoked grant.
- **Membership expiry** (`expires_at`).

"Automatic provisioning selected" means the company has a SCIM connection. Without one, removal is the contractor revoke, and practice sessions expire after at most 7 days. C2 does not shorten that lifetime. It proves that the revoke takes effect on the next request even though the session is still unexpired.

## 2. Enforcement points and maximum delay

The rule is the one ENT-10a2 already states: **a check that starts after the removal commits refuses**. A request whose checks finished before the commit may complete. So the maximum delay is "the request already in flight", and nothing is cached across requests.

| Door | Enforcement point (today) | Max delay | Test in C2 |
|---|---|---|---|
| Open browser tab, contractor practice session (`jg_session`) | `app.contractor_session` → `lp6d_contractor_session_identity` / `contractor_member_active` on every request | next request | each membership removal kind; the session is unexpired; the next list/read/write refuses |
| Open browser tab, SSO-bound identity session | `PersistedAuthProvider.authenticate` → `sso_session_scope` → `contractor_member_active`. SCIM also sets `session.revoked_at`. | next request | SCIM deactivation and member removal; the next request is refused |
| Open browser tab, **ordinary emailed-code identity session** (`jobguard_session`, not SSO-bound) | The session is deliberately left valid, because it may serve other companies (0765:1477–1481). This company is refused per request at `findMembership` / `identity.sso_session_memberships` → `identity.current_memberships`, and at `app.bind_request('real', …)` → `app.lp6_session_authority`. | next request | after each removal kind, the session still authenticates, the removed company is absent from its memberships, and a request bound to that company refuses; another company's membership on the same session still works |
| Grant revoked, membership kept | per command/query: `contractor_allowed` / `xa_covers` | next command | revoke a finance grant; the next finance read refuses and other grants still work |
| Emailed-code sign-in again | `sso_code_signin_allowed` returns allowed when the person has no active membership (0765:424), so sign-in **succeeds**. The removed company is then absent from `sso_session_memberships` → `current_memberships`. | next sign-in | sign-in succeeds and lists no membership for that company |
| Provider sign-in again | `sso_complete` → `contractor_member_active` | next sign-in | `MEMBERSHIP_REVOKED` |
| Emergency access | `identity.sso_emergency_use` → `current_memberships`; `identity.dark_emergency` | next use | a removed member cannot use emergency access |
| Client approver link and session (`app.extra_client_link`, `app.extra_client_session`, `identity.extra_customer_use`, `identity.extra_customer_approval`) | `lp6d_xc_link_current` / `lp6d_client_view_authority`, which check both the client approver and the issuing member | next view or approval | remove the approver: the next view or approval refuses. Remove the issuer: the link stops working. |
| Operative access code (C4, #1213) | redeem and session checks read membership + revocation | next redeem / request | after #1213 lands: revoke, then redeem and session refuse |
| Queued outbound action (outbox), not yet claimed | worker claim `app.claim_worker_action` (0761) | next claim, after §3 | see §3 |
| Outbound action in flight (`executing`) | `app.complete_worker_action` (0761:271–286) moves it to `outcome_unknown` with `AUTHORIZATION_REVOKED` if the author was removed between claim and completion | completion of that attempt | removal between claim and completion → `outcome_unknown` |
| Background check by connection (`identity.sso_action_allowed`) | session revoked/expired + `contractor_allowed` at call time | next call | SCIM deactivation flips it to false |
| Phone (native, queued offline commands) | not built (M3) | — | **E2**, out of C2 |

## 3. The gap found: queued work that can never run is never cancelled

Today, `app.claim_worker_action` (0761:196–252) runs in this order:
1. lock;
2. status;
3. a `contractor_membership_revocation` check, which cancels with `AUTHORIZATION_REVOKED`. It skips `extra.client_approval_request.send`.
4. a `next_attempt_at` backoff return;
5. the author lookup `lp10_action_author`. For a client-approval send, `xc_cancel_authority_loss` / `lp6d_outbox_issuer_authority` also run here. If there is no author, it returns NULL;
6. the order-current check;
7. **only then** the `authorization_expires_at` check.

So when the author's membership is revoked (SCIM, member removal, dark emergency) or expired, or the `action_authorization` itself is revoked, step 5 returns NULL every time. The action is never delivered, which is safe. But it stays `pending` **for ever**: step 7 is never reached, so even its expiry never cancels it, and D6 only lists it once the authorization has expired. Also, a `retryable` client-approval send whose issuer or approver lost authority is only noticed after its backoff (step 4). When it is noticed, it cancels through `contractor.extra.client_authority_lost` rather than `AUTHORIZATION_REVOKED`.

This is not a leak, but it breaks §2's "next claim" rule.

**Fix (one migration, number claimed when building; replaces `app.claim_worker_action` only):** directly after the status step, and before the backoff and the author lookup, cancel with `AUTHORIZATION_REVOKED` and the existing `lp10_worker_audit(item,'authorization_revoked')` when any of these holds:
- the authorizing membership is revoked, expired or contractor-revoked;
- the `action_authorization` is revoked;
- `authorization_expires_at` has passed.

For `extra.client_approval_request.send`, the existing `xc_cancel_authority_loss` check moves to the same place, before the backoff. It keeps its own audit event (`contractor.extra.client_authority_lost`), because client-link authority is a different fact from the authorizing member. Everything after that point is unchanged.

**Tests that change on purpose.** These pin today's "stays pending" behaviour. They are updated in the same PR to the new outcome (`cancelled`, `authorization_revoked` audit), and the PR names them:
- `lp-10-worker-login.integration.test.ts:171–176`: `membership.revoked_at` → claim returns null, stays `pending`.
- `scim-deactivation-access.integration.test.ts:86, 101`: `pending` after SCIM deactivation and worker execution.

**Proof and upgrade lists.** The build adds:
- a new `packages/db/test/migration-proofs/<NNNN>_*.proof.json` (lp0 routine entry for the replaced body, upgrade routine, tenancy: none);
- the replaced body in whichever upgrade tests pin `claim_worker_action`, found by grep at build time (not assumed);
- the stem in purchase-order-audit's deferred list if it is LP-11-dependent.

## 4. Tests (all synthetic, real PostgreSQL)

One file, `packages/db/test/access-removal.integration.test.ts`. Each removal kind runs against each door in §2 that exists today, with these cases:
- the session is still unexpired after the removal;
- the next request refuses with the door's existing code, and nothing is written;
- a read that started before the commit may finish. This is shown with two connections: one is held open after its checks, the removal commits, and the held request commits. The next request refuses.
- a queued action is cancelled at the next claim with `authorization_revoked` (the §3 fix) when its author is SCIM-deactivated, member-removed, expired or contractor-revoked, when its authorization is revoked, or when it expires. A `retryable` action still in backoff is cancelled too. A client-approval send whose issuer or approver lost authority is cancelled during its backoff, with its own event;
- an action in flight when its author is removed ends `outcome_unknown` at completion;
- for an ordinary emailed-code session, the removed company disappears and another company keeps working on the same session;
- client approver links stop working when the approver or the issuer is removed;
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
