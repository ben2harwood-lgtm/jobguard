import { createHash } from "node:crypto";
import { z } from "zod";
import { jobProofStatementViewSchema, JobProofStatementError, proofStatementSchema, type JobProofStatementView } from "./job-proof-statement.js";
import type { TenantTransaction } from "./tenant-context.js";

/**
 * V2-AUTH-1 (Q81, migration 2089): the proof requirement for a linked V2 builder. Main's
 * readJobProofStatement goes through 0734's job_proof_requirement, which refuses a linked session by
 * design (lp6). This reads the V2 mirror instead, which checks the linked credential, the bound
 * firm and the firm's ownership of the job, and then returns exactly what 0734 would. The result is
 * checked the way readJobProofStatement checks main's.
 */
export async function readV2JobProofStatement(db: TenantTransaction, sessionId: string, jobId: string,
  revisionId?: string): Promise<JobProofStatementView> {
  const digest = createHash("sha256").update(sessionId).digest("hex");
  const result = (await db.$client.query<{ result: unknown }>("SELECT app.v2_job_proof_requirement($1,$2,$3) result",
    [digest, jobId, revisionId ?? null])).rows[0]?.result;
  const parsed = jobProofStatementViewSchema.safeParse(result);
  if (!parsed.success) throw new JobProofStatementError("PROOF_SCHEMA_INCONSISTENT");
  const view = parsed.data, no = view.statement?.includesElectricalWork === false;
  if (view.requiredEvidenceType !== (no ? "completion_photo" : "electrical_certificate") ||
    view.stage !== (no ? "completion-photo-stage" : "electrical-stage")) throw new JobProofStatementError("PROOF_SCHEMA_INCONSISTENT");
  return view;
}

/** The signed-in linked builder's real membership, from their verified credential and bound firm, or null. */
export async function v2ProofEditor(db: TenantTransaction, sessionId: string): Promise<string | null> {
  const digest = createHash("sha256").update(sessionId).digest("hex");
  const { rows: [row] } = await db.$client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [digest]);
  return row?.id ?? null;
}

const v2StatementCommand = z.object({ version: z.literal("practice-proof-command.v1"), action: z.literal("answer_statement"),
  commandId: z.string().uuid(), includesElectricalWork: z.boolean() }).strict();

/**
 * Q91 (migration 2101): a linked V2 builder answers "Does this job include electrical work?". Main's
 * JobProofStatementService calls 0734's writer, which runs only on the demo database and refuses a linked
 * session. This calls 2101's V2 mirror, which checks the linked credential, the bound firm and the
 * firm's ownership of the job, and then writes exactly what 0734 would. The command and the result are
 * checked as main's service checks them, and refusals keep main's codes.
 */
export async function answerV2JobProofStatement(db: TenantTransaction, sessionId: string, jobId: string, raw: unknown) {
  const parsed = v2StatementCommand.safeParse(raw);
  if (!parsed.success || !z.string().uuid().safeParse(jobId).success) throw new JobProofStatementError("INVALID_COMMAND");
  const digest = createHash("sha256").update(sessionId).digest("hex");
  try {
    const result = (await db.$client.query<{ result: unknown }>("SELECT app.v2_answer_job_proof_statement($1,$2,$3::jsonb) result",
      [digest, jobId, JSON.stringify(parsed.data)])).rows[0]?.result;
    return z.object({ version: z.literal("practice-proof-statement-result.v1"), jobId: z.string().uuid(), statement: proofStatementSchema })
      .strict().parse(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (["FORBIDDEN", "NOT_FOUND", "PROOF_STATEMENT_FROZEN", "INVALID_COMMAND", "IDEMPOTENCY_CONFLICT"].includes(message))
      throw new JobProofStatementError(message as JobProofStatementError["code"]);
    throw error;
  }
}
