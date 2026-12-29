import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { ActionExecutor, customerSigninLink, requireV2Features, V2PilotFridaySendRepository, V2PilotQuoteSendRepository,
  type OutboundAction, type OutboundAdapter } from "@jobguard/db";
import { PracticeAccess } from "../practice-access.js";
import { BrevoPilotCustomerEmail, pilotCustomerMessage } from "../pilot-customer-email.js";
import { PilotQuoteSendError, type PilotQuoteSendDeps } from "./pilot-quote-send.application.js";

/**
 * CW-47 Friday update send, V2 pilot only (migration 2364). The builder's Send tap records the update to the job's saved
 * customer (FridayUpdateApplication); this then emails that customer ONE link to it, once. A repeat finds the live link
 * and sends nothing; the link lasts 30 days and ends when the builder withdraws it or sends a newer update.
 * Everywhere else this refuses PILOT_SEND_UNAVAILABLE and sends nothing.
 */
/**
 * Outside review BA13: the address the builder confirmed travels with the send and is checked under the database's lock.
 * The first send's id is the update's own command id (sendId omitted); "Send a new link" carries a NEW send id and names the
 * ended link it replaces, so an old request replayed after a withdrawal never sends again.
 */
export const pilotFridayLinkCommandV1 = z.object({ version: z.literal("pilot-friday-link.v1"), commandId: z.guid(),
  expectedRecipient: z.string().trim().min(3).max(320), sendId: z.guid().optional(), replacesLinkId: z.guid().optional() }).strict()
  .refine(input => !input.replacesLinkId || (!!input.sendId && input.sendId !== input.commandId), "A new link needs its own send id");
export const pilotFridayWithdrawCommandV1 = z.object({ version: z.literal("pilot-friday-withdraw.v1"), linkId: z.guid() }).strict();

const LINK_PLACEHOLDER = "https://link-made-when-you-tap-send";
const realAddress = (value: string | null | undefined): value is string =>
  !!value && z.email().safeParse(value).success && !value.toLowerCase().endsWith(".invalid");
/** "week of 21 December 2026": the email's reference. */
export const fridayReference = (week: string) =>
  `week of ${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${week}T00:00:00Z`))}`;

export class PilotFridaySendApplication {
  private readonly access: PracticeAccess;
  private readonly repository: V2PilotFridaySendRepository;
  private readonly quoteLinks: V2PilotQuoteSendRepository;
  constructor(private readonly pool: Pool, private readonly sessionId: string | undefined, private readonly deps: PilotQuoteSendDeps) {
    this.access = new PracticeAccess(pool, sessionId);
    this.repository = new V2PilotFridaySendRepository(pool);
    this.quoteLinks = new V2PilotQuoteSendRepository(pool);
  }

  private async authorize(jobId: string) {
    if (await requireV2Features(this.pool, "open").catch(() => null) !== "pilot") throw new PilotQuoteSendError("PILOT_SEND_UNAVAILABLE");
    return this.access.job(jobId);
  }

  /** Before the tap: who it goes to and exactly what they will read; after: what happened to the newest link. */
  async view(jobId: string, week: string | null) {
    const auth = await this.authorize(jobId);
    const { customer, firm } = await this.quoteLinks.sendDetails(auth.context, jobId);
    const blocked = !customer || !realAddress(customer.email) ? "CUSTOMER_EMAIL_REQUIRED" as const
      : !realAddress(firm.email) ? "FIRM_DETAILS_REQUIRED" as const : null;
    const message = customer && realAddress(customer.email) && week && /^\d{4}-\d{2}-\d{2}$/u.test(week) ? pilotCustomerMessage({ version: "pilot-customer-email.v1",
      category: "friday_link", environment: "pilot_no_charge", to: customer.email, customerName: customer.name || "there", firmName: firm.name,
      replyTo: realAddress(firm.email) ? firm.email : "reply@example.com", reference: fridayReference(week), link: LINK_PLACEHOLDER }) : null;
    return { version: "pilot-friday-send-view.v1" as const, available: blocked === null, blocked,
      customer: customer ? { name: customer.name, email: customer.email } : null, message,
      lastLink: await this.repository.lastLink(auth.context, jobId, auth.digest) };
  }

  /** Emails the link to an update the builder has just sent. Called on the same tap, right after the Send. */
  async send(jobId: string, raw: unknown) {
    const input = pilotFridayLinkCommandV1.safeParse(raw);
    if (!input.success) throw new PilotQuoteSendError("INVALID_PILOT_SEND");
    const auth = await this.authorize(jobId);
    if (!/^https:\/\/[^/]+$/u.test(this.deps.origin)) throw new PilotQuoteSendError("PILOT_SEND_UNAVAILABLE");
    const email = this.deps.email ?? new BrevoPilotCustomerEmail(process.env);
    const { customer, firm } = await this.quoteLinks.sendDetails(auth.context, jobId);
    if (!customer || !realAddress(customer.email)) throw new PilotQuoteSendError("CUSTOMER_EMAIL_REQUIRED");
    if (!realAddress(firm.email)) throw new PilotQuoteSendError("FIRM_DETAILS_REQUIRED");
    const recipient = customer.email;
    if (input.data.expectedRecipient.toLowerCase() !== recipient.toLowerCase()) throw new PilotQuoteSendError("FRIDAY_CHANGED");
    const update = await this.repository.sentUpdate(auth.context, jobId, input.data.commandId);
    if (!update || update.recipient !== recipient) throw new PilotQuoteSendError("FRIDAY_CHANGED");

    const prefix = `${auth.context.tenantId}/${jobId}/${customer.customerId}`;
    const nonce = randomBytes(32).toString("base64url");
    const path = customerSigninLink(`customer-signin-reference.v1:${prefix}/${nonce}`, this.deps.digest);
    const secret = path.split("/").at(-1)!;
    let issued: { outboxId: string };
    try {
      issued = await this.repository.issueLink(auth.context, { jobId, customerId: customer.customerId, sessionDigest: auth.digest,
        linkDigest: this.deps.digest(`customer-link:${secret}`), reference: `customer-friday-signin-reference.v1:${prefix}/${input.data.commandId}/${nonce}`,
        issuerCredential: createHash("sha256").update(this.sessionId!).digest("hex"), commandId: input.data.commandId,
        expectedRecipient: input.data.expectedRecipient, sendId: input.data.sendId ?? input.data.commandId,
        replacesLinkId: input.data.replacesLinkId ?? null });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "FRIDAY_LINK_ALREADY_SENT") return this.result(auth, jobId, "already_sent", recipient);
      if (message === "CUSTOMER_LINK_RATE_LIMITED" || message === "PILOT_SEND_UNAVAILABLE" || message === "FRIDAY_CHANGED"
        || message === "FRIDAY_LINK_ENDED") throw new PilotQuoteSendError(message);
      throw error;
    }
    const adapter: OutboundAdapter = {
      name: "brevo_customer_link", supportsProviderDeduplication: false,
      deliver: async (action: Readonly<OutboundAction>, signinLink?: string) => {
        if (action.recipient !== recipient || !signinLink) return { kind: "outcome_unknown", code: "PILOT_SEND_MISMATCH" };
        return email.deliver({ version: "pilot-customer-email.v1", category: "friday_link", environment: "pilot_no_charge",
          to: recipient, customerName: customer.name || "there", firmName: firm.name, replyTo: firm.email,
          // "/friday" tells the customer's opening page to show the update.
          reference: fridayReference(update.week), link: `${this.deps.origin}${signinLink}/friday` });
      },
      reconcile: async () => "unknown",
    };
    await new ActionExecutor(this.pool, new Map([[adapter.name, adapter]]), { emit: () => {} }, this.deps.digest)
      .execute(auth.context, issued.outboxId);
    return this.result(auth, jobId, "sent", recipient);
  }

  /** Withdraws ONE Friday link by its id (2348's routine). */
  async withdraw(jobId: string, raw: unknown) {
    const auth = await this.authorize(jobId);
    const input = pilotFridayWithdrawCommandV1.safeParse(raw);
    if (!input.success) throw new PilotQuoteSendError("INVALID_PILOT_SEND");
    const last = await this.repository.lastLink(auth.context, jobId, auth.digest);
    if (last?.linkId !== input.data.linkId) throw new PilotQuoteSendError("NOT_FOUND");
    try {
      const outcome = await this.quoteLinks.withdraw(auth.context, jobId, auth.digest, input.data.linkId);
      return { version: "pilot-friday-link-withdrawn.v1" as const, linkId: input.data.linkId, outcome };
    } catch (error) {
      if (error instanceof Error && error.message === "CUSTOMER_LINK_NOT_FOUND") throw new PilotQuoteSendError("NOT_FOUND");
      throw error;
    }
  }

  private async result(auth: { context: Parameters<V2PilotFridaySendRepository["lastLink"]>[0]; digest: string }, jobId: string,
    attempted: "sent" | "already_sent", to: string) {
    const lastLink = await this.repository.lastLink(auth.context, jobId, auth.digest);
    const outcome = attempted === "already_sent" ? attempted : lastLink?.delivery === "sent" ? "sent" : "not_confirmed";
    // Outside review P2: a repeat never claims an email left unless that link's own delivery was confirmed.
    return { version: "pilot-friday-sent.v1" as const, outcome, confirmed: lastLink?.delivery === "sent", to, lastLink };
  }
}
