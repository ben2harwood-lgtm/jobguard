import { customerVariationApprovalCommandV1, customerVariationReadV1 } from "@jobguard/core";
import { z } from "zod";
import type { IdentityApplication } from "./identity.application.js";
import type { IdentityHttpRequest } from "./identity-http.js";
import { CustomerSigninApplication, CustomerRefused, customerRefusal, customerToken } from "./customer-signin.js";
// Refusals the customer can act on: each is a plain 409 with wording, never the generic 503 (H1 EX-03). Only the
// database's own SQLSTATE and message pick one, so nothing else can borrow the wording.
const customerVariationRefusals = {
  VARIATION_LOCKED_BY_FINAL_ACCOUNT: { sqlState: "42501", message: "This extra cannot be approved because the final account is complete." },
  JOB_WORK_CLOSED: { sqlState: "P0001", message: "This extra can't be approved because the work on this job has been closed. Please contact your builder." },
  VARIATION_JOB_BUSY: { sqlState: "40001", message: "Your builder is updating this job right now. Please try again in a minute." },
} as const;
type CustomerVariationRefusal = keyof typeof customerVariationRefusals;
class CustomerVariationRefused extends Error { constructor(readonly code: CustomerVariationRefusal) { super(code); } }
function namedRefusal(error: unknown): CustomerVariationRefusal | null {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const name = Object.keys(customerVariationRefusals).find(key => key === message) as CustomerVariationRefusal | undefined;
  return name && customerVariationRefusals[name].sqlState === code ? name : null;
}
export function customerVariationFailure(error: unknown) {
  if (error instanceof CustomerVariationRefused) return { status: 409, body: {
    code: error.code, message: customerVariationRefusals[error.code].message,
  } };
  return customerRefusal(error);
}
export const CUSTOMER_VARIATION_APPLICATION = "CUSTOMER_VARIATION_APPLICATION";
export const customerVariationActions = ["variations/read", "variation-approvals"] as const;
export type CustomerVariationAction = typeof customerVariationActions[number];
/** Reuses the sign-in session boundary; SQL resolves it again under the commercial locks. */
export class CustomerVariationApplication {
  constructor(private readonly identity: IdentityApplication, private readonly environment: string | undefined) {}
  async run(action: CustomerVariationAction, raw: unknown, request: IdentityHttpRequest): Promise<unknown> {
    try {
      const input = action === "variations/read" ? customerVariationReadV1.parse(raw) : customerVariationApprovalCommandV1.parse(raw);
      await new CustomerSigninApplication(this.identity, this.environment).run("read", { version: "customer-read.v1", jobId: input.jobId }, request);
      // The sign-in boundary has validated this exact cookie and its current server-side scope.
      const token = customerToken(request)!;
      const [tenantId, jobId, customerId] = token.split(".");
      const digest = this.identity.provider.digest(`customer-session:${token}`);
      const result = (await this.identity.provider.repository.pool.query<{ result: unknown }>(
        "SELECT identity.customer_variation($1,$2,$3,$4,$5::jsonb) result",
        [tenantId, jobId, customerId, digest, action === "variations/read" ? null : JSON.stringify(input)],
      )).rows[0]!.result;
      // CW-47 extras send: in the pilot, a customer who opened an extra link also gets that one extra on its own
      // (null for any other link), with the firm and the accepted quote's VAT. Same session checks, read only.
      if (action !== "variations/read" || this.environment !== "pilot_no_charge" || process.env.JOBGUARD_LOCAL_V2 !== "1") return result;
      const pilot = (await this.identity.provider.repository.pool.query<{ result: unknown }>(
        "SELECT identity.v2_pilot_customer_extra($1,$2,$3,$4) result", [tenantId, jobId, customerId, digest])).rows[0]!.result;
      // Outside review BA12-3: main's list holds every priced extra on the job, including ones the builder never sent.
      // In the pilot the customer sees only the one extra their link was sent for, so the list is always empty.
      return { ...(result as object), variations: [], pilot: pilot ?? null };
    } catch (error) {
      const refusal = namedRefusal(error);
      if (refusal) throw new CustomerVariationRefused(refusal);
      if (error instanceof z.ZodError || (error as { code?: string })?.code === "42501") throw new CustomerRefused();
      throw error;
    }
  }
}
export async function customerVariationHttp(application: () => CustomerVariationApplication, action: CustomerVariationAction, request: Request) {
  const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
  try { return Response.json(await application().run(action, await request.json(), { headers: Object.fromEntries(request.headers.entries()) }), { headers }); }
  catch (error) { const failure = customerVariationFailure(error); return Response.json(failure.body, { status: failure.status, headers }); }
}
