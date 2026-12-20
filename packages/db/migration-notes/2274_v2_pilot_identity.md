# 2274 · Pilot identity: real addresses and pilot sessions, pilot only (P1b)

0111 limits every identity address to fictional `.invalid` ones and every challenge, invitation and session to
`synthetic_demo`. A pilot owner signs in with their real address, through the API in `JOBGUARD_ENV=pilot_no_charge`.

- `identity.user_email`, `identity.invitation`, `identity.challenge`: the 0111 email CHECK becomes a shape check
  (`v2_pilot_email_shape`: lower-case, trimmed, NFC, one `@`). The `.invalid` rule moves to the trigger below.
- `identity.invitation`, `identity.challenge`, `identity.session`: environment may be `synthetic_demo` or
  `pilot_no_charge` (`v2_pilot_environment`).
- `identity.challenge.delivery_state` gains `provider_accepted` (P3: the provider took the code).
- `identity.invitation` gains `issuer_kind` (`member` default, or `pilot_operator`), `issuer_user_id` becomes
  nullable, and the role list gains `owner`. `v2_pilot_invitation_issuer`: a member invitation keeps an issuer and
  never has the owner role; a pilot_operator invitation has no issuer, is always `owner` and always `pilot_no_charge`.
  2275 makes the operator function the only writer of `pilot_operator`.
- Trigger `v2_pilot_identity_row` on all four tables (SECURITY DEFINER, owner `jobguard_migration`): unless
  `app.v2_is_pilot()`, it refuses a non-`.invalid` address (`V2_PILOT_ONLY_REAL_EMAIL`), a non-demo environment
  (`V2_PILOT_ONLY_ENVIRONMENT`) and `provider_accepted` (`V2_PILOT_ONLY_DELIVERY_STATE`). So the rehearsal keeps
  every 0111 rule.

The API (`persisted-auth-provider.ts`) now stores addresses NFC-normalised as well as trimmed and lower-cased, and
marks a pilot challenge `provider_accepted` once the provider takes it.

Applied only in the V2 database; a no-op elsewhere. Safe to run twice (each change checks the catalog first).
Rollback: forward-fix preferred. To undo, drop the trigger, `issuer_kind` and the `v2_pilot_*` constraints and
restore 0111's CHECKs; this needs no pilot rows to exist (they would break 0111's CHECKs).
