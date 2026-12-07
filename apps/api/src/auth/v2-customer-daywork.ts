import { customerVariationReadV1 } from "@jobguard/core";
import { z } from "zod";
import type { IdentityApplication } from "./identity.application.js";
import type { IdentityHttpRequest } from "./identity-http.js";
import { CustomerRefused, CustomerSigninApplication, customerRefusal, customerToken } from "./customer-signin.js";

/** V2-F7: the customer's read of every line of each daywork sheet version they can approve. Local V2 practice only;
 * the same sign-in boundary as extras, then SQL checks the session again inside the bound customer scope. */
export class CustomerDayworkApplication {
  constructor(private readonly identity: IdentityApplication, private readonly environment: string | undefined) {}
  async read(raw: unknown, request: IdentityHttpRequest): Promise<unknown> {
    try {
      if (process.env.JOBGUARD_LOCAL_V2 !== "1" || this.environment !== "synthetic_demo") throw new CustomerRefused();
      const input = customerVariationReadV1.parse(raw);
      await new CustomerSigninApplication(this.identity, this.environment).run("read", { version: "customer-read.v1", jobId: input.jobId }, request);
      const token = customerToken(request)!;
      const [tenantId, jobId, customerId] = token.split(".");
      return (await this.identity.provider.repository.pool.query<{ result: unknown }>(
        "SELECT identity.v2_customer_daywork($1,$2,$3,$4) result",
        [tenantId, jobId, customerId, this.identity.provider.digest(`customer-session:${token}`)],
      )).rows[0]!.result;
    } catch (error) {
      if (error instanceof z.ZodError || (error as { code?: string })?.code === "42501") throw new CustomerRefused();
      throw error;
    }
  }
}

export async function customerDayworkHttp(application: () => CustomerDayworkApplication, request: Request) {
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
  try { return Response.json(await application().read(await request.json(), { headers: Object.fromEntries(request.headers.entries()) }), { headers }); }
  catch (error) { const failure = customerRefusal(error); return Response.json(failure.body, { status: failure.status, headers }); }
}
