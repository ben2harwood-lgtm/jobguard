import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { ActionExecutor, customerSigninLink, QuoteDeliveryRepository, requireV2Features, V2PilotQuoteSendRepository,
  type OutboundAction, type OutboundAdapter } from "@jobguard/db";
import { PracticeAccess } from "../practice-access.js";
import { BrevoPilotCustomerEmail, pilotCustomerMessage, type PilotSendResult } from "../pilot-customer-email.js";

/**
 * CW-47, V2 pilot only: the builder's own tap sends their saved customer ONE email with a link to this quote.
 * - The recipient is the job's saved customer email, read here; the page never supplies an address.
 * - One tap, one email: a repeat (double tap, retry, refresh, or an old request replayed after a withdrawal) sends
 *   nothing. Sending a version again after its link ended is its own tap, naming the ended link (2391).
 * - Nothing is sent automatically, again later, or in bulk; no reminders. The link lasts 30 days at most and ends
 *   sooner when the builder withdraws it or sends a newer version.
 * Everywhere else (rehearsal, practice, production) this refuses PILOT_SEND_UNAVAILABLE and sends nothing.
 */
export const pilotQuoteSendCommandV1 = z.object({
  version: z.literal("pilot-quote-send.v1"), commandId: z.guid(), expectedRevision: z.number().int().nonnegative(),
  /** Outside review P1: the address the Send panel showed. If the saved customer changed since, nothing is sent. */
  expectedRecipient: z.string().trim().toLowerCase().pipe(z.email()),
  /** Outside review BA11: sending a version again after its link ended names that ended link (the panel's "Send a new link"). */
  replacesLinkId: z.guid().optional(),
}).strict();
/** The withdraw names the link the Send screen showed (lastLink.linkId). */
export const pilotQuoteWithdrawCommandV1 = z.object({ version: z.literal("pilot-quote-withdraw.v1"), linkId: z.guid() }).strict();
export type PilotQuoteSendCode = "PILOT_SEND_UNAVAILABLE" | "INVALID_PILOT_SEND" | "CUSTOMER_EMAIL_REQUIRED"
  | "FIRM_DETAILS_REQUIRED" | "CUSTOMER_LINK_RATE_LIMITED" | "CUSTOMER_LINK_ENDED" | "NOT_FOUND";
export class PilotQuoteSendError extends Error { constructor(readonly code: PilotQuoteSendCode) { super(code); } }

export type PilotQuoteSendDeps = {
  /** The pilot site's own https origin (the sign-in allowed origin); the emailed link starts with it. */
  origin: string;
  /** identity.provider.digest: derives the link's bearer from its stored reference, as the practice link does. */
  digest: (value: string) => string;
  /** Tests inject a fake; the pilot builds the Brevo sender from its environment. */
  email?: { deliver(raw: unknown): Promise<PilotSendResult> };
};

const LINK_PLACEHOLDER = "https://link-made-when-you-tap-send";
const realAddress = (value: string | null | undefined): value is string =>
  !!value && z.email().safeParse(value).success && !value.toLowerCase().endsWith(".invalid");

export class PilotQuoteSendApplication {
  private readonly access: PracticeAccess;
  private readonly repository: V2PilotQuoteSendRepository;
  private readonly delivery: QuoteDeliveryRepository;
  constructor(private readonly pool: Pool, private readonly sessionId: string | undefined, private readonly deps: PilotQuoteSendDeps) {
    this.access = new PracticeAccess(pool, sessionId);
    this.repository = new V2PilotQuoteSendRepository(pool);
    this.delivery = new QuoteDeliveryRepository(pool);
  }

  private async authorize(jobId: string) {
    if (await requireV2Features(this.pool, "open").catch(() => null) !== "pilot") throw new PilotQuoteSendError("PILOT_SEND_UNAVAILABLE");
    return this.access.job(jobId);
  }

  /** What the Send screen shows before the tap: who it goes to and exactly what they will read. */
  async view(jobId: string) {
    const auth = await this.authorize(jobId);
    const details = await this.repository.sendDetails(auth.context, jobId), { customer, firm } = details;
    const blocked: PilotQuoteSendCode | null = !customer || !realAddress(customer.email) ? "CUSTOMER_EMAIL_REQUIRED"
      : !realAddress(firm.email) ? "FIRM_DETAILS_REQUIRED" : null;
    const message = customer && realAddress(customer.email) ? pilotCustomerMessage({ version: "pilot-customer-email.v1",
      category: "quote_link", environment: "pilot_no_charge", to: customer.email, customerName: customer.name || "there",
      firmName: firm.name, replyTo: realAddress(firm.email) ? firm.email : "reply@example.com", reference: "reference added when sent",
      link: LINK_PLACEHOLDER }) : null;
    return { version: "pilot-quote-send-view.v1" as const, available: blocked === null, blocked,
      customer: customer ? { name: customer.name, email: customer.email } : null,
      firm: { name: firm.name, replyTo: realAddress(firm.email) ? firm.email : null },
      message, lastLink: await this.repository.lastLink(auth.context, jobId, auth.digest),
      /** The saved quote version the panel describes; the send names it, so a newer save in another tab is refused. */
      quoteRevision: details.quoteRevision ?? null, quoteTotalPence: details.quoteTotalPence ?? null };
  }

  async send(jobId: string, raw: unknown) {
    const input = pilotQuoteSendCommandV1.safeParse(raw);
    if (!input.success) throw new PilotQuoteSendError("INVALID_PILOT_SEND");
    const auth = await this.authorize(jobId);
    if (!/^https:\/\/[^/]+$/u.test(this.deps.origin)) throw new PilotQuoteSendError("PILOT_SEND_UNAVAILABLE");
    const email = this.deps.email ?? new BrevoPilotCustomerEmail(process.env);
    const { customer, firm } = await this.repository.sendDetails(auth.context, jobId);
    if (!customer || !realAddress(customer.email)) throw new PilotQuoteSendError("CUSTOMER_EMAIL_REQUIRED");
    if (!realAddress(firm.email)) throw new PilotQuoteSendError("FIRM_DETAILS_REQUIRED");
    const recipient = customer.email;
    if (recipient !== input.data.expectedRecipient) throw new Error("QUOTE_CHANGED");

    // 1. Freeze the exact quote the customer will open (the saved revision the builder is looking at), addressed to
    //    the saved customer, and record its send. A repeat with the same commandId replays these, never duplicates.
    const preview = await this.delivery.preview(auth.context, jobId, recipient, input.data.expectedRevision);
    await this.delivery.issue(auth.context, jobId, { documentId: preview.documentId, contentHash: preview.hash,
      recipient, commandId: input.data.commandId });
    await this.delivery.execute(auth.context, jobId, preview.documentId, "success");

    // 2. Issue the link (2348). A live link for this exact version means it was already sent: nothing more happens.
    const prefix = `${auth.context.tenantId}/${jobId}/${customer.customerId}`;
    const nonce = randomBytes(32).toString("base64url");
    const deliveryReference = `customer-signin-reference.v1:${prefix}/${nonce}`;
    const path = customerSigninLink(deliveryReference, this.deps.digest);
    const secret = path.split("/").at(-1)!;
    let issued: { outboxId: string };
    try {
      issued = await this.repository.issueLink(auth.context, { jobId, customerId: customer.customerId, sessionDigest: auth.digest,
        linkDigest: this.deps.digest(`customer-link:${secret}`), reference: `customer-quote-signin-reference.v1:${prefix}/${preview.documentId}/${nonce}`,
        issuerCredential: createHash("sha256").update(this.sessionId!).digest("hex"),
        commandId: input.data.commandId, replacesLinkId: input.data.replacesLinkId ?? null });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "CUSTOMER_LINK_ALREADY_SENT") return this.result(auth, jobId, "already_sent", recipient);
      if (message === "CUSTOMER_LINK_RATE_LIMITED") throw new PilotQuoteSendError("CUSTOMER_LINK_RATE_LIMITED");
      // This version was sent before and its link has ended: only "Send a new link" (naming that link) sends it again.
      if (message === "CUSTOMER_LINK_ENDED") throw new PilotQuoteSendError("CUSTOMER_LINK_ENDED");
      if (message === "QUOTE_CHANGED") throw new Error("QUOTE_CHANGED");
      // Outside review BE1: the same command id for a different job, version or recipient sends nothing and says so.
      if (message === "COMMAND_CONFLICT") throw new Error("COMMAND_CONFLICT");
      if (message === "PILOT_SEND_UNAVAILABLE") throw new PilotQuoteSendError("PILOT_SEND_UNAVAILABLE");
      throw error;
    }

    // 3. Deliver once. The adapter checks the outbox row still names this customer and builds the message shown on
    //    the Send screen. A lost answer is recorded as "not confirmed" and never retried.
    const document = preview.document;
    const adapter: OutboundAdapter = {
      name: "brevo_customer_link", supportsProviderDeduplication: false,
      deliver: async (action: Readonly<OutboundAction>, signinLink?: string) => {
        if (action.recipient !== recipient || !signinLink) return { kind: "outcome_unknown", code: "PILOT_SEND_MISMATCH" };
        return email.deliver({ version: "pilot-customer-email.v1", category: "quote_link", environment: "pilot_no_charge",
          to: recipient, customerName: customer.name || "there", firmName: document.issuer.name, replyTo: firm.email,
          reference: document.reference, link: `${this.deps.origin}${signinLink}` });
      },
      reconcile: async () => "unknown",
    };
    await new ActionExecutor(this.pool, new Map([[adapter.name, adapter]]), { emit: () => {} }, this.deps.digest)
      .execute(auth.context, issued.outboxId);
    return this.result(auth, jobId, "sent", recipient);
  }

  async withdraw(jobId: string, raw: unknown) {
    const auth = await this.authorize(jobId);
    const input = pilotQuoteWithdrawCommandV1.safeParse(raw);
    if (!input.success) throw new PilotQuoteSendError("INVALID_PILOT_SEND");
    try {
      const outcome = await this.repository.withdraw(auth.context, jobId, auth.digest, input.data.linkId);
      return { version: "pilot-quote-link-withdrawn.v2" as const, linkId: input.data.linkId, outcome };
    } catch (error) {
      if (error instanceof Error && error.message === "CUSTOMER_LINK_NOT_FOUND") throw new PilotQuoteSendError("NOT_FOUND");
      throw error;
    }
  }

  private async result(auth: { context: Parameters<V2PilotQuoteSendRepository["lastLink"]>[0]; digest: string }, jobId: string,
    attempted: "sent" | "already_sent", to: string) {
    const lastLink = await this.repository.lastLink(auth.context, jobId, auth.digest);
    // "sent" only when the provider took it; a lost or refused answer is reported, never retried.
    const outcome = attempted === "already_sent" ? attempted : lastLink?.delivery === "sent" ? "sent" : "not_confirmed";
    // Outside review P2: a repeat never claims an email left unless that link's own delivery was confirmed.
    return { version: "pilot-quote-sent.v1" as const, outcome, confirmed: lastLink?.delivery === "sent", to, lastLink };
  }
}

/** Closed list: SQL diagnostics never reach the page. */
export function pilotQuoteSendFailure(error: unknown): { status: number; code: string } {
  const own = error instanceof Error && "code" in error && typeof error.code === "string" && !/^[0-9A-Z]{5}$/u.test(error.code) ? error.code : null;
  const code = own ?? (error instanceof Error ? error.message : "");
  if (code === "UNAUTHENTICATED") return { status: 401, code };
  if (code === "NOT_FOUND") return { status: 404, code };
  if (code === "PILOT_SEND_UNAVAILABLE" || code === "SYNTHETIC_MODE_REQUIRED") return { status: 403, code: "PILOT_SEND_UNAVAILABLE" };
  if (code === "INVALID_PILOT_SEND") return { status: 400, code };
  if (["CUSTOMER_EMAIL_REQUIRED", "FIRM_DETAILS_REQUIRED", "CUSTOMER_LINK_RATE_LIMITED", "CUSTOMER_LINK_ENDED", "QUOTE_CHANGED", "QUOTE_NOT_ISSUABLE",
    "JOB_PARTIES_REQUIRED", "CUSTOMER_REFUSED", "COMMAND_CONFLICT"].includes(code)) return { status: 409, code };
  // CW-11c: the quote's VAT answer is missing, or changed since it was saved. The builder answers it on the quote, so say so.
  if (code === "QUOTE_VAT_REGISTRATION_NEEDED" || code === "QUOTE_VAT_MODE_CHANGED") return { status: 409, code };
  return { status: 503, code: "PILOT_SEND_FAILED" };
}
