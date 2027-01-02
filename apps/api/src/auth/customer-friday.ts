import { z } from "zod";
import type { IdentityApplication } from "./identity.application.js";
import type { IdentityHttpRequest } from "./identity-http.js";
import { CustomerSigninApplication, CustomerRefused, customerRefusal, customerToken } from "./customer-signin.js";

/** CW-47 Friday update send: the customer's read of the ONE update their emailed link was sent for. V2 pilot only, read only. */
export const customerFridayReadV1 = z.object({ version: z.literal("customer-friday-read.v1"), jobId: z.string().uuid() }).strict();
export type PilotCustomerFriday = { version: "pilot-customer-friday.v1"; jobTitle: string; firmName: string | null; week: string;
  sentAt: string; thisWeek: string[]; nextWeek: string[] };
export class CustomerFridayApplication {
  constructor(private readonly identity: IdentityApplication, private readonly environment: string | undefined) {}
  async run(raw: unknown, request: IdentityHttpRequest): Promise<{ friday: PilotCustomerFriday | null }> {
    if (this.environment !== "pilot_no_charge" || process.env.JOBGUARD_LOCAL_V2 !== "1") throw new CustomerRefused();
    const parsed = customerFridayReadV1.safeParse(raw);
    if (!parsed.success) throw new CustomerRefused();
    // The same session boundary as every customer read, including same-origin and customer/job checks.
    await new CustomerSigninApplication(this.identity, this.environment).run("read", { version: "customer-read.v1", jobId: parsed.data.jobId }, request);
    const token = customerToken(request)!;
    const [tenantId, jobId, customerId] = token.split(".");
    const digest = this.identity.provider.digest(`customer-session:${token}`);
    try {
      const friday = (await this.identity.provider.repository.pool.query<{ result: PilotCustomerFriday | null }>(
        "SELECT identity.v2_pilot_customer_friday($1,$2,$3,$4) result", [tenantId, jobId, customerId, digest])).rows[0]!.result;
      return { friday: friday ?? null };
    } catch (error) {
      if ((error as { code?: string })?.code === "42501") throw new CustomerRefused();
      throw error;
    }
  }
}
export async function customerFridayHttp(application: () => CustomerFridayApplication, request: Request) {
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
  try { return Response.json(await application().run(await request.json(), { headers: Object.fromEntries(request.headers.entries()) }), { headers }); }
  catch (error) { const failure = customerRefusal(error); return Response.json(failure.body, { status: failure.status, headers }); }
}
