# P1a / 2276 — linked practice off in pilot (RED)

V2-only redefine of lp6_session_authority, preserving the existing owner,
SECURITY DEFINER setting, search path and grants. The linked credential branch
returns no rows before linked_practice_authority or anonymous_practice_authority
when the immutable marker says pilot. Real email/session authority is unchanged.
0765, 0741, 0111 and 2001 remain untouched. Rehearsal's original body is preserved
byte for byte except for that conditional guard. Reapplication is a no-op.

The rehearsal bootstrap installs 2273/2276 through the ordinary runner, records
rehearsal, and reapplies them after the existing V2 administrator migrations.
It refuses an existing pilot before any schema or seed setup. seedV2 separately
refuses both pilot environment and pilot marker. settings.mjs/ports stay unchanged.
POST /api/auth/practice returns an empty, uncached 404 in JOBGUARD_ENV=pilot
before JSON parsing, identity lookup, cookie access or mutation.

Proof: tools/v2/pilot.integration.test.mjs tests predecessor-body parity and
owner/grant preservation, plus rehearsal-positive/pilot-negative authority with
the same real linked credential from the seed suite. All earlier rehearsal seed
tests remain in the full suite. The actual route handler is exercised by
apps/web/app/api/auth/practice/route.test.ts including malformed input and no
identity access/cookies in pilot. No real sending or spending.

Recovery: retain the guard in any forward fix. Do not remove it to restore pilot
access; use real identity sign-in after P1b is issued and accepted. This packet
creates no firms, first-owner invitations, outbox changes or pilot operator.
