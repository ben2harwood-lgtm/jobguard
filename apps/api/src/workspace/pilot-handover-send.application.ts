import type { Pool } from "pg";
import { z } from "zod";
import { HandoverReleaseError, HandoverReleaseRepository, PracticeAccessError, practiceMaterialPool, requireV2Features, V2PilotQuoteSendRepository,
  type HandoverEmailOutcome } from "@jobguard/db";
import { PracticeAccess } from "../practice-access.js";
import { BrevoPilotCustomerEmail, pilotCustomerMessage } from "../pilot-customer-email.js";
import { PilotQuoteSendError, pilotQuoteSendFailure, type PilotQuoteSendDeps } from "../quote/pilot-quote-send.application.js";

/**
 * HO-SEND, V2 pilot only (Ben, 22 Dec 2026 20:11: "Pilot builders can email customers the handover link ... themselves").
 * The builder's own tap releases one saved handover version (G3's rules: site finished, the job's current saved customer)
 * and emails that customer ONE link to it, once:
 * - The recipient is the job's saved customer email, read on the server; the page never supplies an address.
 * - The email is claimed in the release's own transaction (2374) before it is sent, and sent only when the release is
 *   new. A repeat of the same tap (double tap, retry, refresh) replays the release and sends nothing.
 * - A lost or refused provider answer is recorded as "not confirmed" and never retried; to try again the builder sends
 *   again, which makes a new release and a new link (the older link then shows "a newer pack is available").
 * Everywhere else (rehearsal, practice, production) this refuses PILOT_SEND_UNAVAILABLE and sends nothing.
 */
export const pilotHandoverSendCommandV1 = z.object({
  version: z.literal("pilot-handover-send.v1"), commandId: z.guid(), handoverVersion: z.number().int().min(1).max(100000),
  /** U7: the address the builder was shown before the tap. The release refuses if the saved one is now different. */
  recipient: z.string().trim().min(3).max(320),
}).strict();

const LINK_PLACEHOLDER = "https://link-made-when-you-tap-send";
const LINK_DAYS = 30;
const realAddress = (value: string | null | undefined): value is string =>
  !!value && z.email().safeParse(value).success && !value.toLowerCase().endsWith(".invalid");
/** "21 January 2027": the email's reference, the last day the link works. */
export const handoverLinkUntil = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" }).format(new Date(iso));

export class PilotHandoverSendApplication {
  private readonly access: PracticeAccess;
  private readonly details: V2PilotQuoteSendRepository;
  constructor(private readonly pool: Pool, private readonly sessionId: string | undefined, private readonly deps: PilotQuoteSendDeps,
    private readonly clock: () => number = Date.now) {
    this.access = new PracticeAccess(pool, sessionId);
    this.details = new V2PilotQuoteSendRepository(pool);
  }

  private async authorize(jobId: string) {
    if (await requireV2Features(this.pool, "open").catch(() => null) !== "pilot") throw new PilotQuoteSendError("PILOT_SEND_UNAVAILABLE");
    const auth = await this.access.job(jobId);
    return { auth, releases: new HandoverReleaseRepository(practiceMaterialPool(this.pool, auth.digest), this.clock) };
  }

  private message(customer: { name: string; email: string }, firm: { name: string; email: string | null }, link: string, until: string) {
    return pilotCustomerMessage({ version: "pilot-customer-email.v1", category: "handover_link", environment: "pilot_no_charge",
      to: customer.email, customerName: customer.name || "there", firmName: firm.name,
      replyTo: realAddress(firm.email) ? firm.email : "reply@example.com", reference: until, link });
  }

  /** What the builder sees before the tap: who it goes to and exactly what they will read. */
  async view(jobId: string) {
    const { auth } = await this.authorize(jobId);
    const { customer, firm } = await this.details.sendDetails(auth.context, jobId);
    const blocked = !customer || !realAddress(customer.email) ? "CUSTOMER_EMAIL_REQUIRED" as const
      : !realAddress(firm.email) ? "FIRM_DETAILS_REQUIRED" as const : null;
    const until = handoverLinkUntil(new Date(this.clock() + LINK_DAYS * 86_400_000).toISOString());
    return { version: "pilot-handover-send-view.v1" as const, available: blocked === null, blocked,
      customer: customer ? { name: customer.name, email: customer.email } : null,
      message: customer && realAddress(customer.email) ? this.message({ name: customer.name, email: customer.email }, firm, LINK_PLACEHOLDER, until) : null };
  }

  /** The builder's tap: release this version to the saved customer and email them its link, once. */
  async send(jobId: string, raw: unknown) {
    const input = pilotHandoverSendCommandV1.safeParse(raw);
    if (!input.success) throw new PilotQuoteSendError("INVALID_PILOT_SEND");
    const { auth, releases } = await this.authorize(jobId);
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    if (!/^https:\/\/[^/]+$/u.test(this.deps.origin)) throw new PilotQuoteSendError("PILOT_SEND_UNAVAILABLE");
    const email = this.deps.email ?? new BrevoPilotCustomerEmail(process.env);
    const { customer, firm } = await this.details.sendDetails(auth.context, jobId);
    if (!customer || !realAddress(customer.email)) throw new PilotQuoteSendError("CUSTOMER_EMAIL_REQUIRED");
    if (!realAddress(firm.email)) throw new PilotQuoteSendError("FIRM_DETAILS_REQUIRED");

    // 1. Release (G3's guards) and claim the one email, in one transaction.
    const released = await releases.release(auth.context, jobId, this.sessionId, { version: "v2-handover-release-command.v1",
      commandId: input.data.commandId, handoverVersion: input.data.handoverVersion, expiresInDays: LINK_DAYS }, { pilot: true, expectedRecipient: input.data.recipient });
    // A repeat of the same tap: nothing more is sent. It reports what happened to the first one's email.
    if (!released.token) return { version: "pilot-handover-sent.v1" as const,
      outcome: released.release.emailed === "sent" ? "already_sent" as const
        // A claim with no recorded answer (the process stopped mid-send): we can't tell if it went, and a new tap won't send.
        : released.release.emailed === "claimed" ? "unknown" as const : "not_confirmed" as const, to: released.release.recipient,
      release: released.release };

    // 2. Email it once. The release read the job's saved customer itself; anything else is never emailed.
    const to = released.recipient;
    let outcome: HandoverEmailOutcome;
    if (to.trim().toLowerCase() !== customer.email) outcome = { kind: "outcome_unknown", code: "PILOT_SEND_MISMATCH" };
    else {
      try {
        outcome = await email.deliver({ version: "pilot-customer-email.v1", category: "handover_link", environment: "pilot_no_charge",
          to, customerName: customer.name || "there", firmName: firm.name, replyTo: firm.email,
          reference: handoverLinkUntil(released.release.expiresAt), link: `${this.deps.origin}/handover/${released.token}` });
      } catch { outcome = { kind: "outcome_unknown", code: "PILOT_SEND_FAILED" }; }
    }
    const release = await releases.recordEmailOutcome(auth.context, jobId, released.release.releaseId, outcome) ?? released.release;
    // "sent" only when the provider took it; a lost or refused answer is reported, never retried.
    return { version: "pilot-handover-sent.v1" as const, outcome: outcome.kind === "succeeded" ? "sent" as const : "not_confirmed" as const,
      to, release };
  }
}

const handoverStatuses: Partial<Record<HandoverReleaseError["code"], number>> = { HANDOVER_RELEASE_INVALID_COMMAND: 400,
  HANDOVER_RELEASE_NOT_FOUND: 404, HANDOVER_SITE_NOT_COMPLETE: 409, HANDOVER_NO_RECIPIENT: 409, HANDOVER_RELEASE_COMMAND_CONFLICT: 409,
  HANDOVER_RELEASE_STALE: 409, HANDOVER_RECIPIENT_CHANGED: 409 };
/** Closed list: G3's own refusals, then CW-47's. SQL diagnostics never reach the page. */
export function pilotHandoverSendFailure(error: unknown): { status: number; code: string } {
  if (error instanceof HandoverReleaseError && handoverStatuses[error.code]) {
    return { status: handoverStatuses[error.code]!, code: error.code === "HANDOVER_NO_RECIPIENT" ? "CUSTOMER_EMAIL_REQUIRED" : error.code };
  }
  return pilotQuoteSendFailure(error);
}
