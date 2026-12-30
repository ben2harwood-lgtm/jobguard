import type { DecisionRecord } from "@jobguard/config";

/**
 * Narrow D04 entry for ONE route: in the pilot, the builder's own tap sends their customer a quote link, an extra link
 * or a Friday update through Brevo (EU). Its own policy version, so approving it approves nothing else under D04.
 * Approved: see the founder's dated approval in docs/decisions/d04-providers-residency.md ("Pilot customer email: Brevo").
 */
export const pilotCustomerEmailDecision = Object.freeze({
  id: "D04", policyVersion: "d04_pilot_customer_email_brevo_v1", status: "approved",
} as const) satisfies DecisionRecord;
