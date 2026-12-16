import type { DecisionRecord } from "@jobguard/config";

/**
 * Narrow D04 entry for ONE route: pilot sign-in codes and owner invites through Brevo (EU).
 * Its own policy version, so approving it approves nothing else under D04. It stays `proposed`
 * until a reviewed change records the founder's dated approval in
 * docs/decisions/d04-providers-residency.md ("Pilot identity email: Brevo").
 */
export const pilotIdentityEmailDecision = Object.freeze({
  id: "D04", policyVersion: "d04_pilot_identity_email_brevo_v1", status: "proposed",
} as const) satisfies DecisionRecord;
