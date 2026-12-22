import { z } from "zod";
import type { DecisionRecord } from "@jobguard/config";
import { pilotCustomerEmailDecision } from "./auth/pilot-customer-email-decision.js";

/**
 * CW-47: the ONLY customer messages the pilot may email, each sent once on the builder's own tap. The firm is the
 * sender ("<firm> via Complete Works") and replies go to the builder's own address. No payment wording, no "JobGuard".
 * Extras and Friday updates join this union in their own PRs.
 */
export const pilotCustomerEmailV1 = z.object({
  version: z.literal("pilot-customer-email.v1"), category: z.literal("quote_link"),
  environment: z.literal("pilot_no_charge"),
  // The same limits as the saved records they come from (customer contact 160, firm trading name 120), so a name the
  // builder could save can never make the email fail after its link is issued (pre-review stall finding).
  to: z.email({ error: "Invalid email" }), customerName: z.string().trim().min(1).max(160),
  firmName: z.string().trim().min(1).max(120), replyTo: z.email({ error: "Invalid email" }),
  reference: z.string().trim().min(1).max(40), link: z.url({ protocol: /^https$/u }),
}).strict();
export type PilotCustomerEmail = z.infer<typeof pilotCustomerEmailV1>;

/** Exactly what the customer receives. The builder's Send screen shows this same text before the tap. */
export function pilotCustomerMessage(message: PilotCustomerEmail): { senderName: string; subject: string; text: string } {
  const senderName = `${message.firmName} via Complete Works`.slice(0, 120);
  return { senderName, subject: `Your quote from ${message.firmName} (${message.reference})`,
    text: `Hello ${message.customerName},\n\n${message.firmName} has sent you a quote (${message.reference}).\n\n`
      + `Open it here to read it and, if you're happy, accept it: ${message.link}\n\n`
      + `The link is for you only and works for 30 days, or until ${message.firmName} sends a new version.\n\n`
      + `Questions? Reply to this email or contact ${message.firmName} directly.` };
}

export class PilotCustomerEmailUnavailable extends Error { readonly code = "PILOT_SEND_UNAVAILABLE"; }
const settingsV1 = z.object({ JOBGUARD_PILOT_BREVO_KEY: z.string().min(20), JOBGUARD_PILOT_SENDER: z.email() });
type Fetch = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

/** D04 gate: only this exact approved entry opens the route. */
export function requirePilotCustomerEmailApproval(decision: DecisionRecord): void {
  if (decision.id !== "D04" || decision.status !== "approved" || decision.policyVersion !== pilotCustomerEmailDecision.policyVersion) {
    throw new PilotCustomerEmailUnavailable("D04 has not approved pilot customer email");
  }
}

export type PilotSendResult = { kind: "succeeded"; providerReference: string } | { kind: "outcome_unknown"; code: string };

/**
 * Brevo transactional API (EU), pilot only. HTTPS only; tests inject fetch. A refusal or lost answer is reported as
 * outcome_unknown and never retried here: the builder decides whether to send again, so a retry can't email twice.
 */
export class BrevoPilotCustomerEmail {
  private readonly settings: z.infer<typeof settingsV1>;
  constructor(raw: Record<string, string | undefined>, private readonly fetchImpl: Fetch = fetch as unknown as Fetch,
    private readonly decision: DecisionRecord = pilotCustomerEmailDecision) {
    requirePilotCustomerEmailApproval(decision);
    if (raw.JOBGUARD_ENV !== "pilot_no_charge") throw new PilotCustomerEmailUnavailable("Pilot customer email is for the pilot only");
    const parsed = settingsV1.safeParse(raw);
    if (!parsed.success) throw new PilotCustomerEmailUnavailable("Pilot email is not configured");
    this.settings = parsed.data;
  }
  async deliver(raw: unknown): Promise<PilotSendResult> {
    requirePilotCustomerEmailApproval(this.decision);
    // By now the link is issued and the outbox row claimed, so a message that doesn't fit is recorded as "not
    // confirmed" (the builder can send again) instead of throwing and leaving the row stuck.
    const parsed = pilotCustomerEmailV1.safeParse(raw);
    if (!parsed.success) return { kind: "outcome_unknown", code: "PILOT_MESSAGE_INVALID" };
    const message = parsed.data;
    if (message.to.toLowerCase().endsWith(".invalid")) throw new PilotCustomerEmailUnavailable("Recipient is not a real address");
    const { senderName, subject, text } = pilotCustomerMessage(message);
    try {
      const response = await this.fetchImpl("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": this.settings.JOBGUARD_PILOT_BREVO_KEY, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ sender: { email: this.settings.JOBGUARD_PILOT_SENDER, name: senderName },
          replyTo: { email: message.replyTo }, to: [{ email: message.to.toLowerCase(), name: message.customerName }],
          subject, textContent: text }),
        signal: AbortSignal.timeout(10_000),
      });
      return response.ok ? { kind: "succeeded", providerReference: `brevo:${message.reference}` }
        : { kind: "outcome_unknown", code: `BREVO_${response.status}` };
    } catch { return { kind: "outcome_unknown", code: "BREVO_NO_ANSWER" }; }
  }
}
