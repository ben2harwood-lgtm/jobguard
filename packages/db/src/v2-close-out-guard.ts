import type { PoolClient } from "pg";
import { PaymentScheduleError } from "./v2-payment-schedule.js";

const v2 = () => process.env.JOBGUARD_LOCAL_V2 === "1" && process.env.JOBGUARD_ENV === "synthetic_demo";

/**
 * K5B-1's lock order, taken first: the job's quote draft row, then the tenant's schedule lock. A stage draft and the
 * final-account lock for the same job therefore run one after the other. The quote draft row is taken FOR SHARE: it
 * still waits for K5B-1's FOR UPDATE, and it doesn't block a customer's quote read or acceptance, which take the job
 * FOR UPDATE and then the quote draft FOR SHARE (a FOR UPDATE here would close that cycle into a deadlock once the
 * lock below takes the job).
 */
async function scheduleLock(client: PoolClient, tenantId: string, jobId: string) {
  await client.query("SELECT 1 FROM app.quote_draft WHERE (tenant_id, job_id) = ($1, $2) FOR SHARE", [tenantId, jobId]);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`v2-schedule:${tenantId}`]);
}

async function hasDraftTables(client: PoolClient) {
  return (await client.query<{ ok: boolean }>("SELECT to_regclass('app.v2_stage_invoice_draft') IS NOT NULL AS ok")).rows[0]?.ok === true;
}

async function liveDrafts(client: PoolClient, tenantId: string, jobId: string) {
  return (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM app.v2_stage_invoice_draft d
    WHERE (d.tenant_id, d.job_id) = ($1, $2) AND NOT EXISTS (SELECT 1 FROM app.v2_stage_invoice_draft_withdrawal w
      WHERE (w.tenant_id, w.job_id, w.quote_revision_id, w.stage_index, w.draft_no)
        = (d.tenant_id, d.job_id, d.quote_revision_id, d.stage_index, d.draft_no))`, [tenantId, jobId])).rows[0]!.n;
}

/**
 * V2-G6 lock guard (Q73). Called first in the final-account lock's own transaction, after its lock_timeout is set.
 * On the local V2 practice stack only: it takes K5B-1's locks before the lock's job and variation locks, and while
 * any stage invoice draft for the job has no withdrawal the lock refuses and writes nothing. Off V2 it does nothing,
 * so main's lock is unchanged for main jobs.
 */
export async function assertNoLiveStageDraft(client: PoolClient, tenantId: string, jobId: string) {
  if (!v2() || !await hasDraftTables(client)) return;
  await scheduleLock(client, tenantId, jobId);
  if (await liveDrafts(client, tenantId, jobId)) throw new PaymentScheduleError("V2_STAGE_DRAFT_OPEN");
}

/**
 * V2-G6 draft guard (Q73). Called by draftStage after it holds the same locks: once the job's final account is locked,
 * no new stage draft can become a second bill for work the final invoice covers.
 */
export async function assertFinalAccountOpen(client: PoolClient, tenantId: string, jobId: string) {
  if ((await client.query("SELECT 1 FROM app.final_account_lock WHERE (tenant_id, job_id) = ($1, $2)", [tenantId, jobId])).rowCount) {
    throw new PaymentScheduleError("FINAL_ACCOUNT_LOCKED");
  }
}
