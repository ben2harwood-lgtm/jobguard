import { z } from "zod";

// Link name is display-only: bounded, rendered as React text, never a business fact.
export function practiceFirmName(raw: unknown): string {
  const name = z.string().trim().min(1).max(40).safeParse(raw);
  return `${name.success ? name.data : "Builder"}'s practice firm`;
}

/** The header a designed page sends to say which session it was loaded under. */
export const PAGE_SESSION_HEADER = "x-jobguard-page-session";

export const tenantIdV1 = z.guid({ error: "Invalid uuid" });
export const jobStatusV1 = z.enum(["draft", "quoting", "accepted", "live", "invoiced", "paid", "lost"]);
export const deliveryStateV1 = z.enum(["not_sent", "queued", "outcome_unknown", "delivered", "unknown"]);
export const paymentStateV1 = z.enum(["not_due", "due", "part_paid", "settled", "unknown"]);
// Shared with the native groundwork; one job-list read contract.
export { coreLoopJobSummaryV1 as jobSummaryV1, coreLoopJobsResponseV1 as jobsResponseV1 } from "@jobguard/core";
import { coreLoopJobSummaryV1 as jobSummaryV1 } from "@jobguard/core";
export const sessionResponseV1 = z.object({ version: z.literal(1), principal: z.object({ displayName: z.string() }), blankCompany: z.boolean().optional(), linkedCompany: z.boolean().optional(), pageSession: z.string().min(1).optional(), tenants: z.array(z.object({ id: tenantIdV1, name: z.string() })) });
export type JobSummary = z.infer<typeof jobSummaryV1>;
export type SessionView = z.infer<typeof sessionResponseV1>;

export class UiRequestError extends Error {
  constructor(readonly code: "UNAUTHENTICATED" | "TENANT_FORBIDDEN" | "NOT_FOUND" | "UNAVAILABLE" | "INVALID_RESPONSE") {
    super(code);
  }
}
