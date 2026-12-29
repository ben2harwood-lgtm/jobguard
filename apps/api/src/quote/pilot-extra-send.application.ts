import { createHash, randomBytes } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { pilotExtraPrice } from "@jobguard/core";
import { ActionExecutor, customerSigninLink, requireV2Features, V2PilotExtraSendRepository, V2PilotQuoteSendRepository,
  type OutboundAction, type OutboundAdapter } from "@jobguard/db";
import { PracticeAccess } from "../practice-access.js";
import { BrevoPilotCustomerEmail, pilotCustomerMessage } from "../pilot-customer-email.js";
import { PilotQuoteSendError, type PilotQuoteSendDeps } from "./pilot-quote-send.application.js";

/**
 * CW-47 extras send, V2 pilot only: the builder's own tap sends their saved customer ONE email about ONE priced extra,
 * with a link to agree to that exact revision (migration 2365).
 * - The recipient is the job's saved customer email, read here; the page never supplies an address.
 * - One tap, one email: a repeat (or an old request replayed after a withdrawal) sends nothing; one command issues at
 *   most one link. Sending a revision again after its link ended is its own tap naming that ended link.
 * - The link lasts 30 days at most, ends sooner when the builder withdraws it or changes the extra, and agrees to
 *   that one revision only.
 * Everywhere else (rehearsal, practice, production) this refuses PILOT_SEND_UNAVAILABLE and sends nothing.
 */
export const pilotExtraSendCommandV1 = z.object({
  version: z.literal("pilot-extra-send.v1"), extraId: z.guid(), revision: z.number().int().positive(),
  /** Outside review P1: the address and total (with VAT as the accepted quote sets it) the Send panel showed. */
  expectedRecipient: z.string().trim().toLowerCase().pipe(z.email()), expectedTotalPence: z.number().int(),
  /** Outside review BA12-2: one id per confirmed send (a retry repeats it), and the ended link a "Send a new link" replaces. */
  commandId: z.guid(), replacesLinkId: z.guid().optional(),
}).strict();
/** The withdraw names the one link the extra's status showed. */
export const pilotExtraWithdrawCommandV1 = z.object({ version: z.literal("pilot-extra-withdraw.v1"), linkId: z.guid() }).strict();

const LINK_PLACEHOLDER = "https://link-made-when-you-tap-send";
const realAddress = (value: string | null | undefined): value is string =>
  !!value && z.email().safeParse(value).success && !value.toLowerCase().endsWith(".invalid");

export class PilotExtraSendApplication {
  private readonly access: PracticeAccess;
  private readonly repository: V2PilotExtraSendRepository;
  private readonly quoteLinks: V2PilotQuoteSendRepository;
  constructor(private readonly pool: Pool, private readonly sessionId: string | undefined, private readonly deps: PilotQuoteSendDeps) {
    this.access = new PracticeAccess(pool, sessionId);
    this.repository = new V2PilotExtraSendRepository(pool);
    this.quoteLinks = new V2PilotQuoteSendRepository(pool);
  }

  private async authorize(jobId: string) {
    if (await requireV2Features(this.pool, "open").catch(() => null) !== "pilot") throw new PilotQuoteSendError("PILOT_SEND_UNAVAILABLE");
    return this.access.job(jobId);
  }

  /** The job's extra links, and for one extra, who the email goes to and exactly what they will read. */
  async view(jobId: string, extraId: string | null) {
    const auth = await this.authorize(jobId);
    const { customer, firm } = await this.quoteLinks.sendDetails(auth.context, jobId);
    const links = await this.repository.links(auth.context, jobId, auth.digest);
    const blocked = !customer || !realAddress(customer.email) ? "CUSTOMER_EMAIL_REQUIRED" as const
      : !realAddress(firm.email) ? "FIRM_DETAILS_REQUIRED" as const : null;
    let extra: { id: string; revision: number; state: string; price: string; totalPence: number | null; message: ReturnType<typeof pilotCustomerMessage> | null } | null = null;
    if (extraId && z.guid().safeParse(extraId).success) {
      const found = await this.repository.extra(auth.context, jobId, extraId);
      if (found) {
        const figures = found.vatCharged === null ? null : pilotExtraPrice(found.extra.pence, found.vatCharged);
        extra = { id: found.extra.id, revision: found.extra.revision, state: found.extra.state,
          price: figures?.words ?? "its price once your quote is accepted", totalPence: figures?.totalPence ?? null,
          message: customer && realAddress(customer.email) ? pilotCustomerMessage({ version: "pilot-customer-email.v1", category: "extra_link",
            environment: "pilot_no_charge", to: customer.email, customerName: customer.name || "there", firmName: firm.name,
            replyTo: realAddress(firm.email) ? firm.email : "reply@example.com", reference: found.reference ?? "your quote",
            link: LINK_PLACEHOLDER }) : null };
      }
    }
    return { version: "pilot-extra-send-view.v1" as const, available: blocked === null, blocked,
      customer: customer ? { name: customer.name, email: customer.email } : null, extra, links };
  }

  async send(jobId: string, raw: unknown) {
    const input = pilotExtraSendCommandV1.safeParse(raw);
    if (!input.success) throw new PilotQuoteSendError("INVALID_PILOT_SEND");
    const auth = await this.authorize(jobId);
    if (!/^https:\/\/[^/]+$/u.test(this.deps.origin)) throw new PilotQuoteSendError("PILOT_SEND_UNAVAILABLE");
    const email = this.deps.email ?? new BrevoPilotCustomerEmail(process.env);
    const { customer, firm } = await this.quoteLinks.sendDetails(auth.context, jobId);
    if (!customer || !realAddress(customer.email)) throw new PilotQuoteSendError("CUSTOMER_EMAIL_REQUIRED");
    if (!realAddress(firm.email)) throw new PilotQuoteSendError("FIRM_DETAILS_REQUIRED");
    const recipient = customer.email;
    if (recipient !== input.data.expectedRecipient) throw new PilotQuoteSendError("EXTRA_CHANGED");
    const found = await this.repository.extra(auth.context, jobId, input.data.extraId);
    if (!found) throw new PilotQuoteSendError("NOT_FOUND");
    // The builder sends the revision they were looking at; a changed or already-answered extra sends nothing.
    if (found.extra.state !== "priced" || found.extra.revision !== input.data.revision || found.vatCharged === null
      || pilotExtraPrice(found.extra.pence, found.vatCharged).totalPence !== input.data.expectedTotalPence) throw new PilotQuoteSendError("EXTRA_CHANGED");

    const prefix = `${auth.context.tenantId}/${jobId}/${customer.customerId}`;
    const nonce = randomBytes(32).toString("base64url");
    const path = customerSigninLink(`customer-signin-reference.v1:${prefix}/${nonce}`, this.deps.digest);
    const secret = path.split("/").at(-1)!;
    let issued: { outboxId: string };
    try {
      issued = await this.repository.issueLink(auth.context, { jobId, customerId: customer.customerId, sessionDigest: auth.digest,
        linkDigest: this.deps.digest(`customer-link:${secret}`), reference: `customer-extra-signin-reference.v1:${prefix}/${found.extra.revisionId}/${nonce}`,
        issuerCredential: createHash("sha256").update(this.sessionId!).digest("hex"), extraId: found.extra.id, revision: found.extra.revision,
        expectedTotalPence: input.data.expectedTotalPence, expectedRecipient: input.data.expectedRecipient,
        commandId: input.data.commandId, replacesLinkId: input.data.replacesLinkId ?? null });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "EXTRA_LINK_ALREADY_SENT") return this.result(auth, jobId, found.extra.id, "already_sent", recipient);
      if (message === "CUSTOMER_LINK_RATE_LIMITED" || message === "PILOT_SEND_UNAVAILABLE" || message === "EXTRA_CHANGED"
        || message === "EXTRA_LINK_ENDED") throw new PilotQuoteSendError(message);
      throw error;
    }

    // Deliver once. A lost answer is recorded as "not confirmed" and never retried.
    const adapter: OutboundAdapter = {
      name: "brevo_customer_link", supportsProviderDeduplication: false,
      deliver: async (action: Readonly<OutboundAction>, signinLink?: string) => {
        if (action.recipient !== recipient || !signinLink) return { kind: "outcome_unknown", code: "PILOT_SEND_MISMATCH" };
        return email.deliver({ version: "pilot-customer-email.v1", category: "extra_link", environment: "pilot_no_charge",
          to: recipient, customerName: customer.name || "there", firmName: firm.name, replyTo: firm.email,
          reference: found.reference ?? "your quote",
          // "/extra" tells the customer's opening page to show the extra, not the quote.
          link: `${this.deps.origin}${signinLink}/extra` });
      },
      reconcile: async () => "unknown",
    };
    await new ActionExecutor(this.pool, new Map([[adapter.name, adapter]]), { emit: () => {} }, this.deps.digest)
      .execute(auth.context, issued.outboxId);
    return this.result(auth, jobId, found.extra.id, "sent", recipient);
  }

  /** Withdraws ONE link by its id (2348's routine): a late retry answers "already_ended" and can't end a newer link. */
  async withdraw(jobId: string, raw: unknown) {
    const auth = await this.authorize(jobId);
    const input = pilotExtraWithdrawCommandV1.safeParse(raw);
    if (!input.success) throw new PilotQuoteSendError("INVALID_PILOT_SEND");
    const links = await this.repository.links(auth.context, jobId, auth.digest);
    // Only a link this screen shows as an extra link; the quote link has its own button.
    if (!links.some(link => link.linkId === input.data.linkId)) throw new PilotQuoteSendError("NOT_FOUND");
    try {
      const outcome = await this.quoteLinks.withdraw(auth.context, jobId, auth.digest, input.data.linkId);
      return { version: "pilot-extra-link-withdrawn.v1" as const, linkId: input.data.linkId, outcome };
    } catch (error) {
      if (error instanceof Error && error.message === "CUSTOMER_LINK_NOT_FOUND") throw new PilotQuoteSendError("NOT_FOUND");
      throw error;
    }
  }

  private async result(auth: { context: Parameters<V2PilotExtraSendRepository["links"]>[0]; digest: string }, jobId: string, extraId: string,
    attempted: "sent" | "already_sent", to: string) {
    const link = (await this.repository.links(auth.context, jobId, auth.digest)).find(item => item.extraId === extraId) ?? null;
    const outcome = attempted === "already_sent" ? attempted : link?.delivery === "sent" ? "sent" : "not_confirmed";
    // Outside review P2: a repeat never claims an email left unless that link's own delivery was confirmed.
    return { version: "pilot-extra-sent.v1" as const, outcome, confirmed: link?.delivery === "sent", to, link };
  }
}
