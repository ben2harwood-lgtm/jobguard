import { z } from "zod";

/** Each name is the path of the job route that answers the same read for one job. */
export const jobReadNames = ["quotes/acceptance", "customer-invoices", "value", "close-out/account", "final-check", "work-state", "payment-schedule", "stage-invoices"] as const;
export type JobReadName = (typeof jobReadNames)[number];
export const JOB_READS_MAX_JOBS = 25;

/** `status` is what the single job route would have answered; `body` is its body. A job that isn't the firm's has no tenant and no reads. */
export const jobReadsResponseV1 = z.object({
  version: z.literal("job-reads.v1"),
  jobs: z.array(z.object({
    jobId: z.guid(), tenantId: z.guid().nullable(),
    reads: z.partialRecord(z.enum(jobReadNames), z.object({ status: z.number().int(), body: z.unknown() })),
  })),
});
