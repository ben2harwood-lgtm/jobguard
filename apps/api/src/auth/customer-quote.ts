import { customerQuoteAcceptanceV1, customerQuoteDocument, customerQuoteReadV1, quoteDocumentV1 } from "@jobguard/core";
import type { IdentityApplication } from "./identity.application.js";
import type { IdentityHttpRequest } from "./identity-http.js";
import { CustomerSigninApplication, CustomerRefused, customerToken, customerRefusal } from "./customer-signin.js";
export const CUSTOMER_QUOTE_APPLICATION = "CUSTOMER_QUOTE_APPLICATION";
export const customerQuoteActions = ["quote", "quote-accept"] as const;
export type CustomerQuoteAction = typeof customerQuoteActions[number];
export class CustomerQuoteApplication {
  constructor(private readonly identity: IdentityApplication, private readonly environment: string | undefined) {}
  async run(action: CustomerQuoteAction, raw: unknown, request: IdentityHttpRequest): Promise<unknown> {
    const parsed = (action === "quote" ? customerQuoteReadV1 : customerQuoteAcceptanceV1).safeParse(raw);
    if (!parsed.success) throw new CustomerRefused();
    // Reuse the session boundary unchanged, including same-origin and customer/job checks.
    await new CustomerSigninApplication(this.identity, this.environment).run("read", { version: "customer-read.v1", jobId: parsed.data.jobId }, request);
    const token = customerToken(request)!;
    const [tenant, job, customer] = token.split(".");
    try {
      // CW-31: in the pilot the customer's page also shows the job's title and when they accepted (same session checks).
      const pilot = action === "quote" && this.environment === "pilot_no_charge" && process.env.JOBGUARD_LOCAL_V2 === "1"
        ? (await this.identity.provider.repository.pool.query<{ result: PilotQuoteFacts }>(
          "SELECT identity.v2_pilot_customer_quote_facts($1,$2,$3,$4) result",
          [tenant, job, customer, this.identity.provider.digest(`customer-session:${token}`)],
        )).rows[0]!.result
        : undefined;
      return customerView((await this.identity.provider.repository.pool.query<{ result: unknown }>(
        "SELECT identity.customer_portal_quote($1,$2,$3,$4,$5::jsonb) result",
        [tenant, job, customer, this.identity.provider.digest(`customer-session:${token}`), JSON.stringify(parsed.data)],
      )).rows[0]!.result, pilot);
    } catch (error) { if ((error as { code?: string })?.code === "42501") throw new CustomerRefused(); throw error; }
  }
}
/** #1132 review: the customer is sent their copy of the quote; a room shown as one total carries that total, never its line prices. */
export type PilotQuoteFacts = { jobTitle: string; acceptedAt: string | null };
export function customerView(result: unknown, pilot?: PilotQuoteFacts): unknown {
  const withPilot = (value: unknown) => pilot ? { ...(value as object), pilot: { jobTitle: pilot.jobTitle, acceptedAt: pilot.acceptedAt } } : value;
  const quote = (result as { quote?: { document?: unknown } | null } | null)?.quote;
  if (!quote?.document) return withPilot(result);
  return withPilot({ ...(result as object), quote: { ...quote, document: customerQuoteDocument(quoteDocumentV1.parse(quote.document)) } });
}
export async function customerQuoteHttp(application: () => CustomerQuoteApplication, action: CustomerQuoteAction, request: Request): Promise<Response> {
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
  try { return Response.json(await application().run(action, await request.json(), { headers: Object.fromEntries(request.headers.entries()) }), { headers }); }
  catch (error) { const failure = customerRefusal(error); return Response.json(failure.body, { status: failure.status, headers }); }
}
