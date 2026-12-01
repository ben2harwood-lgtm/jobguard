# 2103 — Q99 V2-CUST-LINK: the V2 rehearsal issues a customer link, and the customer reads and accepts the quote (RED)

Local V2 only: a no-op outside `jobguard_v2_local`, without 2001's `v2_practice_firm` policy, or when not run by
the V2 bootstrap's administrator. The shared migration runner (as `jobguard_migration`) records it and skips it,
on a fresh rehearsal and on an upgraded one alike; the bootstrap's own pass applies it (round 2, review P1).
Bootstrap applies it after the firm lock (2047, 2059), the materials enquiry (2079) and the price book (2095).
Numbered from the V2 migration register; the merge renumbers it if needed.

Main's customer-link routines refuse every database except `jobguard_synthetic_demo`, so the V2
rehearsal could preview a room-layout quote but couldn't give the customer a link to it (#1132 review P1 #2).
Inside the V2 database only, 2103 redefines six of them with main's own latest body. The one change in each
is that predicate. It still refuses every other database, and in `jobguard_v2_local` it also needs the shared
practice tenant (`11111111-1111-4111-8111-111111111111`):

| Routine | Main's latest body |
|---|---|
| `app.demo_issue_customer_link` (issue) | 0749 |
| `identity.customer_portal_use` (sign in, read, sign out) | 0765 |
| `identity.customer_portal_quote` (quote read and accept) | 0765 |
| `app.lp11_open_customer_scope` (lp11 customer scope) | 0765 |
| `identity.extra_customer_use` (main's sign-in tries it first; it must hand over) | 0765 |
| `app.lp11_open_extra_customer` (its lp11 scope) | 0765 |

`app.customer_portal_issuer` is left alone: the practice link never calls it (Q99 dry-check, 30 Nov).

`CREATE OR REPLACE` keeps each routine's owner, SECURITY DEFINER, search_path and grants. 2103 has no
SET ROLE or DROP. Its OWNER TO, GRANT and REVOKE lines touch only the V2 objects it creates, plus the read
grants its own issuer role needs.
Main's migration files are not changed.

## Issuing builder (desktop review P1 #1, round 1)

A linked V2 builder acts through the shared practice membership (`d1500000-…0003`), and that is the
membership main's grant records as issuer. So if the real builder's own owner membership was revoked or
expired, main's `customer_portal_current` still passed. In V2 only, 2103 adds:

- `app.v2_customer_link_issuer`: one row per grant, the issuing builder's identity tenant and owner membership
  (no credential). Firm-locked (`v2_practice_firm`), RLS forced, no role granted, append-only by trigger.
- An AFTER INSERT trigger on `app.customer_portal_grant` that writes that row from the builder's own linked
  credential. The issuing request names the credential in the transaction setting `app.v2_link_issuer_credential`
  (`ShadowDemoGuideRepository.issueCustomerLink`). The trigger clears the setting, verifies the credential
  live through main's `app.linked_practice_authority` and checks it belongs to this job's firm. Without it the
  grant refuses.
- `app.customer_portal_current` redefined as main's latest body (0733) with one appended conjunct,
  `app.v2_customer_link_issuer_current(g)`: the issuing builder is still an owner (not revoked, not expired,
  no contractor revocation) and still linked to this job's firm. Main's sign-in, read and accept all call it,
  so a builder who leaves stops the link before and after the customer signs in.

## Round 2 (desktop review at 0bb2469b)

- **Owner.** The issuer table and its three routines belong to `jobguard_v2_link_issuer`: NOLOGIN, NOINHERIT,
  BYPASSRLS (it reads the builder's own membership in the builder's identity tenant), with SELECT on
  `app.job`, `app.membership`, `app.contractor_membership_revocation`,
  `control_plane.identity_practice_company` and `control_plane.identity_practice_credential`, and EXECUTE on
  `app.linked_practice_authority`. Nothing else.
- **No locks in the recheck.** `app.v2_customer_link_issuer_current` is one read with no row locks, like the rest
  of main's grant check. It can't wait after `customer_portal_use` has read its clock, and it adds nothing to the
  lock order a firm reset uses (firm link, then practice session).
- **Builder revoke.** Main's revoke needs a real-tenant issuer, which a linked V2 builder isn't.
  `app.v2_customer_link_revoke(t, j, session_digest)` (owner `jobguard_migration`, EXECUTE to `jobguard_runtime`)
  uses main's issue-time request-bound check and job ownership, revokes every live grant on the job, cancels any
  unsent sign-in message and audits `customer_portal.revoked`. The route is `DELETE
  /api/jobs/[id]/shadow-demo/customer-link`, V2 rehearsal only, with the same origin and pairing checks as issue.

Parity: `tools/v2-customer-link.test.mjs` checks 2103's text against main's latest definition (one line
differs, by the predicate only). "Q99 parity" in `tools/v2/seed.integration.test.mjs` checks the live V2
catalog the same way, plus owner, SECURITY DEFINER, config and grants, and runs 2103 in a scratch database
to show it does nothing outside V2.

Knock-on: customer variations, stages, messages, practice pay-now and extra approvals have no
database-name check of their own and use these routines, so in V2 they open for a customer already signed
in to that job, with main's checks unchanged. The seed suite proves a customer of one firm's job can't
reach another firm's job through any of them, and that pay-now writes nothing.

Expand-only: one new V2 table and one NOLOGIN V2 role, no change to main's tables or data. Restart bootstrap is safe. Roll back by removing the bootstrap
line and restarting the V2 rehearsal from a fresh `.jobguard/v2` (the routines then return to main's bodies
on the next fresh build). Forward fix preferred.
