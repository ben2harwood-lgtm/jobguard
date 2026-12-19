import { jobChangesV1, type JobChanges } from "@jobguard/core";
import { z } from "zod";

// The small first response comes from the same reconciled snapshot as the full read.
const [unavailable, account] = jobChangesV1.options;
const row = account.shape.differences.element;
const bill = account.shape.latestBill.unwrap();
export const changesViewHeader = "X-Job-Changes-View";
const version = z.literal("job-changes-summary.v1");
export const changesSummaryV1 = z.union([
  unavailable.extend({ version }),
  account.pick({ jobId: true, state: true, netChange: true }).extend({
    version,
    acceptedQuote: account.shape.acceptedQuote.pick({ net: true }),
    latestBill: bill.pick({ kind: true, net: true }).nullable(),
    differences: z.array(row.pick({
      variationId: true, description: true, kind: true, amount: true, inBill: true,
    }).extend({ status: z.enum(["approved", "pending", "declined"]) })),
  }),
]);
export type ChangesSummary = z.infer<typeof changesSummaryV1>;

export function summariseChanges(view: JobChanges): ChangesSummary {
  if (!("differences" in view)) return { ...view, version: version.value };
  const { jobId, state, acceptedQuote, latestBill, netChange, differences } = view;
  return {
    version: version.value, jobId, state, netChange, acceptedQuote: { net: acceptedQuote.net },
    latestBill: latestBill && { kind: latestBill.kind, net: latestBill.net },
    differences: differences.map(({ variationId, description, kind, amount, inBill, approval }) => ({
      variationId, description, kind, amount, inBill, status: typeof approval === "string" ? approval : "approved",
    })),
  };
}
