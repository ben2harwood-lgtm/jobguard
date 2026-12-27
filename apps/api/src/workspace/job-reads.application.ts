import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { practiceOwnedJobsSql, PracticeAccessError, v2CloseOutPool, withTenant } from "@jobguard/db";
import { z } from "zod";
import { CustomerInvoiceApplication } from "../customer-invoice.application.js";
import { FinalCheckApplication } from "../final-check.application.js";
import { JobWorkStateApplication } from "../job-work-state.application.js";
import { PracticeAccess, practiceBindingFailure } from "../practice-access.js";
import { QuoteApplication } from "../quote/quote.application.js";
import { ValueApplication } from "../value/value.application.js";
import { PaymentScheduleApplication } from "./payment-schedule.application.js";
import { StageInvoiceApplication } from "./stage-invoice.application.js";
import { V2CloseOutApplication } from "./v2-close-out.application.js";
import { JOB_READS_MAX_JOBS, jobReadNames, type JobReadName } from "./job-reads.contracts.js";

const queryV1 = z.object({
  jobIds: z.array(z.uuid()).min(1).max(JOB_READS_MAX_JOBS),
  reads: z.array(z.enum(jobReadNames)).min(1).max(jobReadNames.length),
}).strict();
export class JobReadsError extends Error { constructor(readonly code: "INVALID_JOB_READS") { super(code); } }

export type JobReadOutcome = { ok: true; value: unknown } | { ok: false; error: unknown };
export type JobReadsForJob = { jobId: string; tenantId: string | null; reads: Partial<Record<JobReadName, JobReadOutcome>> };
/** Reads run a few at a time, so one page never takes every database connection. */
const AT_ONCE = 4;

/**
 * Main's access object with job() answered from one sign-in check and one list of the firm's own jobs. The list is the
 * same one authorizePracticeJob uses (practiceOwnedJobsSql); a job that isn't on it is refused the same way, and every
 * read still runs under the firm lock. It lives for one request, so a signed-out session is refused by the next one.
 */
async function batchAccess(pool: Pool, sessionId: string | undefined, jobIds: readonly string[]) {
  const access = new PracticeAccess(pool, sessionId);
  const auth = await access.session();
  const { rows } = await withTenant(pool, auth.context, async ({ $client: client }) =>
    client.query<{ id: string }>(`${practiceOwnedJobsSql()} SELECT id FROM practice_owned_job WHERE id = ANY($2::uuid[])`,
      [auth.context.tenantId, jobIds, auth.digest])).catch(practiceBindingFailure);
  const owned = new Set(rows.map(row => row.id));
  access.session = async () => auth;
  access.job = async (id: unknown) => {
    if (typeof id !== "string" || !owned.has(id)) throw new PracticeAccessError("NOT_FOUND");
    return auth;
  };
  return { access, owned, tenantId: auth.context.tenantId };
}

/**
 * V2 only. Today, To check, Money and Jobs need the same few reads for every job the firm has. Asked for one at a time
 * they were five or more requests per job, each checking the sign-in again. This runs the same application reads for up
 * to 25 jobs in one request. It adds no figure of its own, and one job's failed read never hides another's.
 */
export class JobReadsApplication {
  constructor(private readonly pool: Pool, private readonly sessionId?: string) {}

  async read(raw: unknown): Promise<JobReadsForJob[]> {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    const query = queryV1.safeParse(raw);
    if (!query.success) throw new JobReadsError("INVALID_JOB_READS");
    const jobIds = [...new Set(query.data.jobIds.map(id => id.toLowerCase()))], reads = [...new Set(query.data.reads)];
    const { access, owned, tenantId } = await batchAccess(this.pool, this.sessionId, jobIds);
    const { pool, sessionId } = this;
    // As createWorkspaceApplication builds it: receipts and invoices run with the person's own linked credential.
    const invoicePool = sessionId ? v2CloseOutPool(pool, createHash("sha256").update(sessionId).digest("hex")) : pool;
    const quote = new QuoteApplication(pool, sessionId, access), value = new ValueApplication(pool, sessionId, access);
    const invoices = new CustomerInvoiceApplication(invoicePool, sessionId, access);
    const closeOut = new V2CloseOutApplication(pool, sessionId, access), finalCheck = new FinalCheckApplication(pool, sessionId, access);
    const run: Record<Exclude<JobReadName, "final-check">, (jobId: string) => Promise<unknown>> = {
      "quotes/acceptance": id => quote.acceptanceView(id), "customer-invoices": id => invoices.get(id), value: id => value.read(id),
      "close-out/account": id => closeOut.read(id),
      "work-state": id => new JobWorkStateApplication(pool, sessionId, access).get(id),
      "payment-schedule": id => new PaymentScheduleApplication(pool, sessionId, access).read(id),
      "stage-invoices": id => new StageInvoiceApplication(pool, sessionId, access).read(id),
    };
    const answers = jobIds.map(jobId => ({ jobId, tenantId: owned.has(jobId) ? tenantId : null, reads: {} } as JobReadsForJob));
    const settle = async (read: () => Promise<unknown>): Promise<JobReadOutcome> => {
      try { return { ok: true, value: await read() }; } catch (error) { return { ok: false, error }; }
    };
    const todo = answers.filter(answer => answer.tenantId !== null).flatMap(answer => reads.filter(name => name !== "final-check").map(name => async () => {
      const outcome = answer.reads[name] = await settle(() => run[name as Exclude<JobReadName, "final-check">](answer.jobId));
      // A Final Check is only worth reading once the bill's own read says it has finished.
      if (name === "close-out/account" && reads.includes("final-check") && outcome.ok && (outcome.value as { checkStatus?: unknown }).checkStatus === "completed") {
        answer.reads["final-check"] = await settle(() => finalCheck.get(answer.jobId));
      }
    }));
    await Promise.all(Array.from({ length: AT_ONCE }, async () => { for (let next = todo.shift(); next; next = todo.shift()) await next(); }));
    return answers;
  }
}
