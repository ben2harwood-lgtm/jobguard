# Access removal v1 (EP-C2)

Status: synthetic only. Plan: `docs/planning/enterprise-r1-c2-access-removal-plan.md` (#1224 rev 4). Migration `0804_access_removal_claim.sql`.

## Rule

A check that **starts after a removal commits** refuses the person. A request whose checks finished before the commit may complete. Nothing is cached across requests. The maximum delay is therefore the request already in flight, except for the documented limits below.

## Ways access is removed

- SCIM deactivation (`identity.scim_deactivate`): sets `app.membership.revoked_at`, revokes that company's SSO-bound sessions, and revokes the person's grants.
- Member removal (`identity.member_remove`) and dark-emergency `revoke_member` (`identity.dark_emergency`): set `app.membership.revoked_at`.
- Contractor membership revoke: writes `app.contractor_membership_revocation`.
- Grant revocation (`app.role_grant_revocation`): the session stays valid, and each command or query refuses for the revoked grant (`contractor_allowed` / `xa_covers`).
- Membership expiry (`expires_at`).

## Doors

| Door | Enforcement point | Max delay | Pinned by |
|---|---|---|---|
| Contractor practice session (`jg_session`) | `app.contractor_session` → `contractor_member_active` per request | next request | `access-removal.integration.test.ts` (each removal kind; other company unaffected) |
| SSO-bound identity session | `sso_session_scope` → `contractor_member_active`; SCIM revokes the session | next request | `scim-deactivation-access` G1, G3 |
| Ordinary emailed-code identity session | left valid on purpose; the removed company is absent from `current_memberships`, and requests bound to it refuse | next request | `scim-deactivation-access` G2, G3 |
| Emailed-code sign-in again | sign-in succeeds; the removed company is not listed | next sign-in | `scim-deactivation-access` G6 |
| Provider sign-in again | `sso_complete` → `MEMBERSHIP_REVOKED` | next sign-in | `scim-deactivation-access` G6 |
| Background check by connection | `identity.sso_action_allowed` | next call | `scim-deactivation-access` G5, G7 |
| Client approver link and session | `lp6d_xc_link_current` / `lp6d_client_view_authority` (approver and issuer). After issuer removal, decided links keep their history read. | next view or approval | `extra-approval-chain` |
| Queued outbound action | `app.claim_worker_action` (0804): see below | next claim | `lp-10-worker-login` (C2 block), `scim-deactivation-access` G5/G7, `extra-approval-chain` LATER-SAFETY-36 |
| Outbound action in flight | `app.complete_worker_action` → `outcome_unknown` | completion of that attempt | `lp-10-worker-login` |
| Operative access code (C4) | redeem and session checks | next redeem / request | with C4 (#1213) |
| Phone and offline queues | not built | — | E2 / E4 |

## Queued work (0804)

`app.claim_worker_action` makes these checks right after the status step, before the backoff and the author lookup:
1. For `extra.client_approval_request.send`, `app.xc_cancel_authority_loss` runs first. If it cancels, it keeps its own audit (`contractor.extra.client_authority_lost`) and the sibling-link cancellation, and the claim returns `NULL`.
2. The action is cancelled with `AUTHORIZATION_REVOKED` and audit `outbox.authorization_revoked`, never delivered, when:
   - for any action type, the `action_authorization` is revoked or `authorization_expires_at` has passed; or
   - for every type except client-approval sends, the authorizing membership is revoked, expired or contractor-revoked.

A cancelled action is final. Anything still needed is approved again by someone who has access.

## Stated limits

- A request already running when the removal commits may complete.
- Without SCIM, practice sessions live up to 7 days. The removal still refuses the next request, but the session row stays until it expires.
- Ordinary emailed-code sessions stay valid for the person's other companies.
- Outside this contract are the customer portal (`identity.customer_portal_use`, which checks issuer revocation in `app.customer_portal_current`) and WORM commands (`app.worm_claim` cancels queued commands on author removal).
