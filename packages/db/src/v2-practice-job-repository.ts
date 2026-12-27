import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

export type PracticeJobErrorCode = "PRACTICE_JOB_EDITOR_REQUIRED" | "PRACTICE_JOB_REFUSED" | "PRACTICE_JOB_ALREADY_USED";
export class PracticeJobError extends Error {
  constructor(readonly code: PracticeJobErrorCode) {
    super(code);
  }
}

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
/** The credential digest the work-plan editor check takes for a practice session's cookie value. */
export const practiceJobCredentialDigest = (sessionId: string) => sha(sessionId);

type Client = { query: <T extends Record<string, unknown> = Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<{ rows: T[] }> };
/**
 * Marks the job inside the caller's transaction, so a refusal rolls back whatever the caller wrote with it (CW-22 review:
 * the practice draft is made and marked in one transaction, never left behind as an ordinary draft).
 */
export async function markPracticeJobIn(client: Client, credentialDigest: string, jobId: string): Promise<void> {
  const { rows: [editor] } = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [credentialDigest]);
  if (!editor?.id) throw new PracticeJobError("PRACTICE_JOB_EDITOR_REQUIRED");
  try {
    await client.query("SELECT app.v2_mark_practice_job($1, $2)", [jobId, editor.id]);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("PRACTICE_JOB_ALREADY_USED")) throw new PracticeJobError("PRACTICE_JOB_ALREADY_USED");
    if (message.includes("PRACTICE_JOB_REFUSED")) throw new PracticeJobError("PRACTICE_JOB_REFUSED");
    throw error;
  }
}
/** True when the job is marked as the signed-in firm's practice job (row security limits the read to that firm). */
export async function isPracticeJobIn(client: Client, jobId: string): Promise<boolean> {
  return (await client.query("SELECT 1 FROM app.v2_practice_job WHERE job_id = $1", [jobId])).rows.length > 0;
}

/**
 * CW-22: the firm's practice job, from the guided first job. Migration 2345 keeps a marked job from being sent, linked,
 * accepted, started or having an extra approved; the screens leave it out of the firm's figures.
 */
export class PracticeJobRepository {
  constructor(private readonly pool: Pool) {}

  /** Marks one of the firm's own jobs as practice, owner only. Marking it again changes nothing. */
  async mark(context: VerifiedTenantContext, sessionId: string, jobId: string): Promise<void> {
    await withTenant(this.pool, context, async ({ $client: client }) => markPracticeJobIn(client as unknown as Client, sha(sessionId), jobId));
  }

  /** The firm's practice jobs. Row security limits the read to the signed-in firm. */
  async list(context: VerifiedTenantContext): Promise<string[]> {
    return withTenant(this.pool, context, async ({ $client: client }) =>
      (await client.query<{ id: string }>("SELECT job_id::text AS id FROM app.v2_practice_job ORDER BY marked_at")).rows.map(row => row.id));
  }
}
