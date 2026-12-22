# D04 — Providers and residency

- **Status:** `proposed`
- **Owner / required approver:** Data/security owner
- **Policy version:** `provider_residency_policy_v1`
- **Dated approver evidence:** None — proposed on 2026-09-13. Approval is founder-reserved; a future approval must identify approver, date, evidence URI/reference, and the exact policy version.
- **Applicable environment / jurisdiction:** Real-data pilot and production; EU/UK personal-data boundary with UK-primary deployment
- **Source / supporting review:** `BUILD_PLAN.md` §4 and Appendix C; `AGENTS.md` §5.11 (rev 3.0); current vendor deployment evidence and data/security review required
- **Executable feature gate:** `G1, G3, the applicable track gate (G4-C or G4-S) and G5 as applicable; provider_dispatch requires D04 through requireApprovedDecision`

## Exact proposed policy

Personal data may use only individually verified EU/UK processing, storage and logging routes, with no silent global fallback. Approval must enumerate actual AI, speech, authentication/commercial email, telemetry, OCR, sync, object/backup, banking, payment and accounting destinations, subprocessors, retention/training and deletion behavior.

## Approval requirement

This record is not approval and must fail closed wherever its executable gate applies. Changing this policy requires a new version and must not rewrite historic terms or facts.

## M2-2 dark inbound-intake seam (29 October 2026)

`FakeMerchantIntakePort` is an unregistered, in-process test adapter, restricted by
`JOBGUARD_ENV=synthetic_demo`; unset, pilot and production values refuse every entry point.
It accepts only fixed fictional fixture IDs and `.invalid` sender/alias bindings supplied
by the server-owned test setup. No mailbox, SMTP/IMAP, inbound HTTP endpoint, credentials,
outbound email, remote-URL fetch, OCR or external storage route is implemented or approved.
Original fixture bytes, SHA-256 hashes, synthetic object version IDs, source pages and
receipt records stay in memory for the lifetime of the fake; there is no external storage,
processing, logging, subprocessor, training or retention destination. Nothing is logged.
Synthetic version IDs prove this adapter contract, not S3 verification or durable evidence.
No new dependency or migration is required. Live intake remains behind D04 and G2 and needs
an approved provider/data-flow entry, durable storage and command processing, real attachment
inspection and release evidence before it can be registered. This entry grants no approval.

## P3 pilot identity email seam (16 December 2026)

A Brevo (EU) transport for pilot sign-in codes and owner invites exists in
`apps/api/src/auth/pilot-identity-email.ts`, but is unconstructable while this record is
`proposed`: `requirePilotEmailApproval` refuses unless its narrow entry
`d04_pilot_identity_email_brevo_v1` (`apps/api/src/auth/pilot-email-decision.ts`) is `approved`;
approving it approves nothing else under D04. Approval would need to enumerate Brevo's EU processing,
storage, logging, subprocessors, retention and DPA. Data flow:
`docs/operations/identity-email-data-flow.md` (P3 section). No send has happened.

## Pilot identity email: Brevo (approved entry `d04_pilot_identity_email_brevo_v1`)

- **Route entry status:** `approved` for this single route only. The record's own Status and the broad `provider_residency_policy_v1` stay `proposed`.
- **Approver / evidence:** Ben Harwood (founder), FRM SYSTEMS LTD. Intent was given on 12 Dec 2026 (project message cmsg_017sAKPbdvcrmzH55hP5zkSL4yCDHqk19QwsQUXwCkDCYJ). Confirmation in his own words: 16 Dec 2026 22:17 UTC, project message cmsg_017sAKPbdvcrmzH55hP5zkSL81J4LrG4rA3M9oZDXp9MGH ("I approve Brevo for pilot sign-in and invite emails only").
- **Route:** Brevo (Sendinblue SAS, France) transactional API `https://api.brevo.com/v3/smtp/email`, free tier, called by the JobGuard API on the OVH UK pilot server.
- **Data sent:** recipient email address, an eight-digit sign-in code, or a single-use https invite link. Nothing else: no names, firm data, ids, digests or customer content. Only `identity_challenge` and `pilot_owner_invite` are accepted; every other kind is refused before the network.
- **Residency (Brevo's statement, checked 16 Dec 2026):** stored in the EU. Primary hosting is OVH (France, Germany) with Google Cloud (Belgium) copies; backups are encrypted. Brevo's DPA and subprocessor list must be accepted and saved at sign-up, and re-checked before production.
- **Retention:** Brevo's transactional logs follow its default retention. JobGuard keeps only the keyed digest of the code (0111) and no message copy.
- **Kill switch:** remove `JOBGUARD_PILOT_BREVO_KEY` or revert this entry to `proposed`. Sign-in then fails closed, with no fallback.
- **Scope limits:** pilot (`pilot_no_charge`) only. No customer, crew, marketing or payment email. Production needs a new entry.

## Pilot customer email: Brevo (approved entry `d04_pilot_customer_email_brevo_v1`)

- **Route entry status:** `approved` for this single route only (CW-47). The record's own Status, the broad `provider_residency_policy_v1` and the sign-in entry above are unchanged.
- **Approver / evidence:** Ben Harwood (founder), FRM SYSTEMS LTD. 18 Dec 2026 19:42 UTC, decision card cmsg_017sAKPbdvcrmzH55hP5zkSL7S1GWS1wAUT3Q9A8TGGTeE ("Yes: quotes, extras, Friday update": quote links, extra links and the Friday update may go to real customers, only on the builder's own tap; crew lists, payments and inbound mail stay off). 18 Dec 2026 19:48 UK, decision card cmsg_017sAKPbdvcrmzH55hP5zkSL278SKVXbvpKTVi5knSMA7f ("Yes, on the free plan": Brevo sends them).
- **Route:** Brevo (Sendinblue SAS, France) transactional API `https://api.brevo.com/v3/smtp/email`, free plan, called by the API on the OVH UK pilot server, from `no-reply@completeworkshq.co.uk` as "<firm> via Complete Works", Reply-To the builder's own firm email.
- **Data sent:** the customer's name and email address, the firm's name and email, the quote reference and a single https link to that quote. No prices, quote lines, addresses, ids or digests are in the email. Categories (`apps/api/src/pilot-customer-email.ts`): `quote_link`, and `extra_link` (CW-47 extras send, migration 2365: the same data, with the accepted quote's reference and a link to one extra; the extra's words and price are only on the page behind the link), and `friday_link` (CW-47 Friday update send, migration 2364: the same data, with the week instead of a quote reference and a link to that week's update; the update's words are only on the page behind the link). And `handover_link` (HO-SEND, migration 2374: the customer's name and email, the firm's name and email, and a single https link to the handover pack the builder released, with the date it works until; the pack itself is only on the page behind the link).
- **Sending rules:** one email per builder tap (`app.v2_pilot_issue_customer_link`, migration 2348, refuses a second live link for the same quote version; `app.v2_pilot_issue_extra_link`, migration 2365, for the same extra revision; `app.v2_pilot_issue_friday_link`, migration 2364, for the same sent update, which only the job's saved customer email can receive; `app.v2_pilot_close_email`, migration 2374, one claim per handover release, only for that release's own recipient); nothing automatic, repeated, scheduled or bulk; a lost provider answer is recorded as not confirmed and never retried. The link lasts 30 days at most and ends sooner when the builder withdraws it or sends a newer version.
- **Volume:** the free plan's 300 emails a day covers all pilot mail (sign-in and customer). Anything that would need more goes back to Ben before any spending.
- **Residency, retention:** as the sign-in entry above. JobGuard keeps the outbox record (recipient, content hash, status) and the link's keyed digest, never the link itself.
- **Kill switch:** remove `JOBGUARD_PILOT_BREVO_KEY` or revert this entry to `proposed`. Sending then fails closed, with no fallback; the Send screen says sending is unavailable.
- **Scope limits:** pilot (`pilot_no_charge`, V2 pilot database) only. No crew, marketing, reminder, payment or inbound email. Production needs a new entry.
