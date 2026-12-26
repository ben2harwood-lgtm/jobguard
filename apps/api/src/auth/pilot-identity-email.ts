import { z } from "zod";
import { BRAND_NAME } from "@jobguard/core";
import type { DecisionRecord } from "@jobguard/config";
import { pilotIdentityEmailDecision } from "./pilot-email-decision.js";
import { FixtureIdentityEmail, IdentityRouteBlocked } from "./identity-email.js";

/** What PersistedAuthProvider needs from any identity email route. */
export interface IdentityEmailSender {
  assertRecipient(email: string, environment: string): void;
  deliver(raw: unknown): Promise<{ environment: string; externalActions: 0 | 1 }>;
}

/**
 * P3: the ONLY message kinds a pilot transport may send. Customer emails, texts and payments
 * are never sent in pilot; anything else throws before any network call.
 */
export const pilotIdentityEmailV1 = z.discriminatedUnion("category", [
  z.object({
    version: z.literal("identity-email.v1"), category: z.literal("identity_challenge"),
    challengeId: z.guid({ error: "Invalid uuid" }), email: z.email({ error: "Invalid email" }), code: z.string().regex(/^\d{8}$/u),
    environment: z.literal("pilot_no_charge"),
  }).strict(),
  z.object({
    version: z.literal("identity-email.v1"), category: z.literal("pilot_owner_invite"),
    invitationId: z.guid({ error: "Invalid uuid" }), email: z.email({ error: "Invalid email" }), link: z.url({ protocol: /^https$/u }),
    environment: z.literal("pilot_no_charge"),
  }).strict(),
]);
export type PilotIdentityEmail = z.infer<typeof pilotIdentityEmailV1>;

const pilotSettingsV1 = z.object({
  JOBGUARD_PILOT_BREVO_KEY: z.string().min(20),
  JOBGUARD_PILOT_SENDER: z.email(),
});
/** PH-2: the sender name is the brand, never a setting. */
export const pilotSenderName = BRAND_NAME;

export class PilotEmailUnavailable extends Error { readonly code = "PILOT_EMAIL_UNAVAILABLE"; }

type Fetch = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

/** Builds the subject and plain-text body. Only the code or link leaves the server; never ids, digests or keys. */
export function pilotMessageText(message: PilotIdentityEmail): { subject: string; text: string } {
  if (message.category === "identity_challenge") {
    return { subject: `Your ${BRAND_NAME} sign-in code: ${message.code}`,
      text: `Your ${BRAND_NAME} sign-in code is ${message.code}.\n\nIt works once and expires in 10 minutes. If you didn't ask for it, ignore this email.` };
  }
  return { subject: `You're invited to set up your business on ${BRAND_NAME}`,
    text: `You've been invited to set up your business on ${BRAND_NAME}.\n\nOpen this link to start: ${message.link}\n\nIt works once and expires in 72 hours.` };
}

/**
 * Brevo transactional API (EU). HTTPS only; CI never calls it (tests inject fetch).
 * The transport enforces D04 itself (at construction and again before every send), so a direct
 * construction cannot bypass the factory's gate.
 */
export class BrevoPilotIdentityEmail implements IdentityEmailSender {
  private readonly settings: z.infer<typeof pilotSettingsV1>;
  constructor(raw: Record<string, string | undefined>, private readonly fetchImpl: Fetch = fetch as unknown as Fetch,
    private readonly decision: DecisionRecord = pilotIdentityEmailDecision) {
    requirePilotEmailApproval(decision);
    const parsed = pilotSettingsV1.safeParse(raw);
    // A missing or bad key means no route at all; never a fallback to the catcher.
    if (!parsed.success) throw new PilotEmailUnavailable("Pilot email is not configured");
    this.settings = parsed.data;
  }
  assertRecipient(email: string, environment: string): void {
    if (environment !== "pilot_no_charge") throw new IdentityRouteBlocked("Pilot email route is for pilot only");
    if (!z.email().safeParse(email).success || email.toLowerCase().endsWith(".invalid")) throw new IdentityRouteBlocked("Recipient is not a real address");
  }
  async deliver(raw: unknown): Promise<{ environment: "pilot_no_charge"; externalActions: 1 }> {
    requirePilotEmailApproval(this.decision);
    const message = pilotIdentityEmailV1.parse(raw);
    this.assertRecipient(message.email, message.environment);
    const { subject, text } = pilotMessageText(message);
    const response = await this.fetchImpl("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": this.settings.JOBGUARD_PILOT_BREVO_KEY, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ sender: { email: this.settings.JOBGUARD_PILOT_SENDER, name: pilotSenderName },
        to: [{ email: message.email.toLowerCase() }], subject, textContent: text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new PilotEmailUnavailable(`Pilot email refused (${response.status})`);
    return { environment: "pilot_no_charge", externalActions: 1 };
  }
}

/** The exact (narrow) D04 policy version the Brevo route must be approved under. */
export const pilotEmailD04PolicyVersion = pilotIdentityEmailDecision.policyVersion;

/**
 * D04 gate: the Brevo route exists only when its narrow D04 entry (pilot-email-decision.ts) is approved
 * for that exact policy version. Today it is `proposed`, so pilot refuses before any transport (or network) exists.
 * Request flags, env values or caller-supplied claims cannot approve it; only a reviewed change to
 * the decision record (founder-reserved, with dated evidence) can.
 */
export function requirePilotEmailApproval(decision: DecisionRecord): void {
  if (decision.id !== "D04" || decision.status !== "approved" || decision.policyVersion !== pilotEmailD04PolicyVersion) {
    throw new PilotEmailUnavailable("D04 has not approved a pilot identity email route");
  }
}

/**
 * The catcher stays the default. Pilot uses Brevo only once D04 is approved; production has no route.
 * Sign-in to real pilot addresses also needs P1b's 2274 (0111 still limits challenges to `.invalid`).
 */
export function identityEmailFor(environment: string, raw: Record<string, string | undefined>, fetchImpl?: Fetch,
  decision: DecisionRecord = pilotIdentityEmailDecision): IdentityEmailSender {
  if (environment === "synthetic_demo") return new FixtureIdentityEmail();
  if (environment === "pilot_no_charge") { requirePilotEmailApproval(decision); return new BrevoPilotIdentityEmail(raw, fetchImpl, decision); }
  throw new PilotEmailUnavailable("No identity email route is approved for this environment");
}
