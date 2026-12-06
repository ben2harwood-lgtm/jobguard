# EP-C4b: a redeemed operative can use the site screens, plus the owner and phone pages (plan, rev 3)

Status: plan for review. Follows C4 (PR #1213, migration 0792). Closes desktop round 2 P1-1 on #1204, which was narrowed to "do this with the C4 UI", and the C4 UI follow-ups (owner roster screen, phone redeem page, journey test).
Scope: synthetic demo only, like C4 (`OPERATIVE_SYNTHETIC_ONLY` everywhere else). Migration `0796` (reserved 6 Dec; built on `claude/ep-c4-ui-41auxy`, rev 3 records the deferred revocation trigger built after Neon r2).

## 1. The gap

A code-only operative who redeems a code gets an identity session (`jobguard_session` cookie, `identity.session` plus `identity.operative_session` bound to one membership). Every contractor site route (`/api/contractor/site/jobs`, log an extra, visits) authenticates through `contractorSessionContext`, which reads the **practice** session cookie `jg_session` (`control_plane.contractor_practice_session`). So a redeemed operative is signed in but cannot see their assigned jobs. C4b closes that hop: "owner adds operative, operative types code, operative sees their assigned jobs on the site screen".

**Not in C4b (rev 3, Neon r2):** attaching a photo on `/site/extra` goes through `POST /api/northside/photo`, which works only for the made-up Northside practice company (`app.northside_run`, 0165/0167 refuse any company with real sign-in rows). A company whose owner signs in through `/api/auth/session` therefore cannot attach the practice photo, so "log an extra with a photo" is not part of this journey. That is a separate piece, **C4c: site photo evidence for a real-sign-in company** (a contractor-session photo upload that feeds `photoEvidenceId`), recorded in the follow-ups. The server-side log itself is unchanged: once `contractorSessionContext` resolves the operative's membership, the site extra commands apply the same operative rules they do today.

## 2. Options considered

1. **Teach every contractor route a second principal** (identity session resolved to a membership). This touches about 66 route verbs, `ContractorRepository.resolveSession` and every definer that takes the practice digest, so it is RED everywhere. Rejected for R1.
2. **Redeem also mints a practice session bound to the same membership** (chosen). All contractor authorisation stays exactly as it is today: membership active, contractor revocation, role and scope, assignment. The new code is the mint and its revocation paths.

## 3. Design (option 2)

- `identity.operative_redeem_finish` (0792) already returns `('session', membership_id, tenant_id)` in the redeem transaction. A new definer, `identity.operative_site_session(p_identity_session uuid, p_practice uuid)`, runs in the **same transaction** right after finish, as the same caller (`jobguard_identity`, EXECUTE for that role only). It:
  - refuses outside a synthetic database;
  - re-reads `identity.operative_session` for `p_identity_session`: it must exist, be unrevoked, and have been written by this transaction (row `xmin` equals the current transaction id; the redeem window row is deleted on success, so an age check alone is not enough);
  - refuses if that identity session already has a link;
  - inserts `control_plane.contractor_practice_session` for the operative's membership, digest from the existing `app.contractor_practice_session_digest(p_practice)`, `expires_at` equal to the identity session's expiry (12 h);
  - records the link in a new `identity.operative_site_session(identity_session_id PK, practice_session_digest UNIQUE, tenant_id, membership_id, created_at)` with FKs to `identity.operative_session`, the practice session digest and `app.membership`; RLS on, no grants.
- The app generates the practice token with `randomUUID()`, the same as today's practice sessions. The redeem route sets both cookies and clears any `jg_practice_pair` cookie left on a shared browser, with the same flags as their existing issuers and a 12 h `maxAge` (Next.js `cookies.set` takes seconds, `43200`; Express `maxAge` is milliseconds, so the value is set per framework) (this also fixes the Neon LATER on #1213: the cookie lived 24 h while the session lived 12 h).
- **Revocation follows the identity session, in the database, at commit (rev 3):** a `DEFERRABLE INITIALLY DEFERRED` constraint trigger on `identity.session` (`identity.operative_site_session_end`, `AFTER UPDATE OF revoked_at`, fires only when `revoked_at` goes from null to set) revokes the linked live practice session **at COMMIT**. Deferring it means the audit head is locked after the transaction's domain locks (a replacing redeem's new identity and practice sessions), as AGENTS.md 5.4 requires; an immediate row trigger would take `audit_head FOR UPDATE` first. A deferred row trigger still fires once per row, so its **first firing locks every live practice session linked to an identity session this transaction revoked, in `session_id` order**, before any seal; the other rows of a multi-row sign-out find them already held. Across tenants (invalidate-all) each tenant's head is still taken in row order, and a `SET CONSTRAINTS ALL IMMEDIATE` in the same transaction would fire the trigger early (no path does that alongside an identity revocation). The practice session guard (0765) needs a `contractor.practice_session.revoked` audit event for that update. The trigger seals it through **0765's own practice-revocation scope**, `control_plane.lp11_practice_revoke_audit`, keyed by `(transaction_id, session_id)`, which the audit writer and integrity policies already admit through `app.lp11_practice_revoke_event`. The revocation queues 0765's deferred audit check behind it in the same commit, and that check deletes the scope row once it has found the event, so two or more sessions revoked in one transaction each get their own row and nothing is left behind. The only addition is an audit-head policy, `lp11_operative_site_head` (`app.lp11_operative_site_head(tenant)`, true only for a tenant with a pending revocation row in this transaction). The trigger revokes at its own `clock_timestamp()` reading and only a session that is unrevoked, unexpired and created before that reading, so revoking an already-expired identity session is a no-op rather than a guard error. Every path that revokes the identity session therefore ends site access too, with no app change per path:
  - **Sign out everywhere** (`identity.operative_sign_out_everywhere`);
  - **Sign-out on the phone** (`/api/auth/signout`, which also clears both cookies);
  - **Removing the operative** (member remove) and **invalidate all sessions**;
  - **Redeeming on a phone that holds another live session:** finish already revokes the prior identity session (CSRF-checked), so its linked practice session ends too.
  - Membership revocation alone is also refused by contractor routes through `contractor_member_active` and the 0765 revocation readers.
- **Shared phone:** operative A redeems, then operative B redeems on the same phone with A's CSRF token. A's identity and practice sessions are both revoked, and `/site/jobs` now answers with B's assignments only. Without A's CSRF token, B's redeem is refused (C4 rule) and A stays signed in.
- **Shared phone, then an email sign-in (pre-review P1-1):** operative A redeems, then person B signs in by email on the same phone. `/api/auth/verify` (synthetic) always clears `jg_session` and `jg_practice_pair` on success, so B never acts through A's site session, and when the request carries A's CSRF token it signs A's identity session out (A's practice session then ends at commit). Without that token A's sessions are left unreachable (no cookie remains) and expire within 12 h.

## 4. Pages

- **Owner roster:** `/admin/contractor/operatives`. It loads `/api/auth/session` (owner membership and CSRF), then `operative-roster-query.v1`. It shows each operative's name, when they were added, whether a code is open and until when, and when they last signed in.
  - **Add an operative** (display name only) shows the new code **once**: large monospace text in groups of four, an expiry time, and a "Copy code" button. The code is held only in component state; reloading the page loses it, and the page says so.
  - Per operative: **Issue a new code** (shown once), **Cancel code**, **Sign out everywhere**. The last one asks for a second click to confirm.
  - Refusals in plain words:
    - `OPERATIVE_SSO_REQUIRED`: "Your company uses single sign-on, so codes are switched off."
    - `OPERATIVE_REISSUE_LIMIT`: "Too many codes today for this person. Try tomorrow."
    - `OPERATIVE_ADMIN_REFUSED`: "Only the company owner can do this."
    - `OPERATIVE_SYNTHETIC_ONLY`: "Practice only."
- **Phone redeem:** `/sign-in/operative`.
  - One text field labelled "Your sign-in code", with `autocomplete="one-time-code"`, `autocapitalize="characters"` and `spellcheck=false`. Spaces, hyphens, lower case and I/L/O are accepted (the server already normalises them).
  - If a session is live on the phone, its CSRF token is sent; otherwise none.
  - Success goes to `/site/extra`, where the operative sees their assigned jobs (the photo step there is Northside-only; see C4c in section 1). `INVALID_CODE` reads "That code didn't work. Check it with whoever gave it to you; each code works once and expires." `RATE_LIMITED` reads "Too many tries from here. Wait a few minutes."
- Both pages target WCAG 2.2 AA (axe plus keyboard, as F8) at 360 and 1280 widths.

## 5. Tests

- **db (real PostgreSQL):**
  - redeem then site session mints exactly one linked practice session with the same expiry;
  - `contractorSessionContext` on it resolves the operative's membership, and `assignedJobs` lists only their assignments;
  - sign-out-everywhere, operative removal, membership revocation and phone sign-out each make the next `assignedJobs` refuse;
  - one statement that revokes two linked phones of the same operative revokes both at commit, writes two audit events, and leaves no `lp11_practice_revoke_audit` rows; the trigger is deferrable and initially deferred;
  - the shared-phone case;
  - the definer refuses an identity session that is not an operative session, one committed by an earlier transaction (even under a second old: the `xmin` rule, not an age), or a second mint for the same session;
  - runtime, worker and PUBLIC cannot execute it;
  - 0796 proof, later-empty-tables (both new tables) and the purchase-order-audit skip are added.
- **api/web:** the redeem route sets both cookies with 12 h `maxAge` and clears the pairing cookie; email verify clears `jg_session` and the pairing cookie and signs out the prior session only with its CSRF token; sign-out clears both; route tests cover each refusal code mapping.
- **e2e (mocked transport):** the owner adds an operative and sees the code once; the operative redeems on a 360-wide phone and lands on the site screen with their assigned jobs; axe and keyboard on both pages. The mocked journey does not claim a photo or a logged extra (C4c).

## 6. Decisions (builder)

1. Minting a practice session reuses all existing contractor authorisation, so there is no second principal on 66 routes.
2. The practice session's life is capped by the identity session. Its revocation paths are listed explicitly and each one is tested.
3. The code is shown once and never stored in the browser. Reloading loses it, and issuing a new one is the recovery.
4. Photo evidence for a real-sign-in company is C4c, not C4b: the journey ends at "sees assigned jobs".
5. Pilot and production stay refused (C4's synthetic-only rule) until the approved pilot entitlement path exists.

## 7. Review route

RED (sessions and sign-in): Neon plan check on this document. The build PR gets the rule-29 pre-review, then desktop Codex. The build starts after #1213 merges (no stacking).
