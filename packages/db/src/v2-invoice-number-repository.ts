import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

/**
 * Q150 (V2 only): the firm's invoice number run. The owner sets the prefix and the next number; every V2 invoice the
 * firm issues takes the next number inside its own issuing transaction (migration 2308).
 */
export const invoiceNumberRunV1 = z.strictObject({
  version: z.literal("v2-invoice-number-run.v1"),
  commandId: z.uuid().transform(value => value.toLowerCase()),
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  prefix: z.string().regex(/^[A-Z0-9]{1,10}$/u),
  nextNumber: z.number().int().min(1).max(999_999_999),
});
export type InvoiceNumberRunCommand = z.input<typeof invoiceNumberRunV1>;
export type InvoiceNumberRun = { prefix: string; nextNumber: number; highestIssued: number; revision: number };

export class InvoiceNumberRunError extends Error {
  constructor(readonly code: "INVOICE_NUMBER_RUN_INVALID" | "INVOICE_NUMBER_EDITOR_REQUIRED" |
    "INVOICE_NUMBER_RUN_VERSION_CONFLICT" | "INVOICE_NUMBER_RUN_BACKWARDS" | "PREFIX_UNAVAILABLE") {
    super(code);
  }
}

const known = new Set(["INVOICE_NUMBER_RUN_INVALID", "INVOICE_NUMBER_EDITOR_REQUIRED", "INVOICE_NUMBER_RUN_VERSION_CONFLICT",
  "INVOICE_NUMBER_RUN_BACKWARDS", "PREFIX_UNAVAILABLE"]);
const typed = (error: unknown): never => {
  const message = (error as { message?: string }).message;
  if (message && known.has(message)) throw new InvoiceNumberRunError(message as InvoiceNumberRunError["code"]);
  throw error;
};
const digest = (sessionId: string) => createHash("sha256").update(sessionId).digest("hex");

type Queryable = { query: PoolClient["query"] };
async function readOn(client: Queryable, sessionId: string): Promise<InvoiceNumberRun | null> {
  const editor = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [digest(sessionId)])
    .then(result => result.rows[0]?.id ?? null, (error: { code?: string }) => {
      if (error.code === "28000" || error.code === "42501") return null;
      throw error;
    });
  if (!editor) throw new InvoiceNumberRunError("INVOICE_NUMBER_EDITOR_REQUIRED");
  const { rows: [run] } = await client.query<{ prefix: string; nextNumber: string; highestIssued: string; revision: number }>(`
    SELECT prefix, next_number AS "nextNumber", highest_issued AS "highestIssued", revision
    FROM app.v2_invoice_number_run WHERE firm_key = app.current_firm_profile_key()`);
  return run ? { prefix: run.prefix, nextNumber: Number(run.nextNumber), highestIssued: Number(run.highestIssued),
    revision: run.revision } : null;
}

export class InvoiceNumberRunRepository {
  constructor(private readonly pool: Pool) {}

  /** The firm's run, or null before the owner sets one. Owner only. */
  async read(context: VerifiedTenantContext, sessionId: string): Promise<InvoiceNumberRun | null> {
    return withTenant(this.pool, context, async ({ $client: client }) => readOn(client, sessionId));
  }

  /**
   * Sets the prefix and next number. The command id is kept on the audit event: the same command replays only while
   * the run is still at the revision it made, so a retried request after success returns that run.
   */
  async set(context: VerifiedTenantContext, sessionId: string, input: InvoiceNumberRunCommand): Promise<InvoiceNumberRun> {
    const parsed = invoiceNumberRunV1.safeParse(input);
    if (!parsed.success) throw new InvoiceNumberRunError("INVOICE_NUMBER_RUN_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const { rows: [prior] } = await client.query<{ payload: { references: Record<string, string> } }>(`
        SELECT payload FROM app.audit_event WHERE event_type = 'v2.invoice_number_run.set'
          AND payload->'references'->>'commandId' = $1`, [command.commandId]);
      if (prior) {
        const saved = prior.payload.references;
        if (saved.prefix !== command.prefix || saved.nextNumber !== String(command.nextNumber)
          || saved.revision !== String(command.expectedRevision + 1)) throw new InvoiceNumberRunError("INVOICE_NUMBER_RUN_VERSION_CONFLICT");
        // Read on this transaction's own client: a second connection here stalls a one-connection pool (Codex P2-9).
        const current = await readOn(client, sessionId);
        if (!current || current.revision !== command.expectedRevision + 1) throw new InvoiceNumberRunError("INVOICE_NUMBER_RUN_VERSION_CONFLICT");
        return current;
      }
      const { rows: [row] } = await client.query<{ run: InvoiceNumberRun & { editor: string } }>(
        "SELECT app.v2_set_invoice_number_run($1, $2, $3, $4) AS run",
        [digest(sessionId), command.prefix, command.nextNumber, command.expectedRevision]).catch(typed);
      const { editor, ...saved } = row!.run;
      await appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`,
        eventType: "v2.invoice_number_run.set", subjectType: "firm_profile",
        subjectRef: (await client.query<{ key: string }>("SELECT app.current_firm_profile_key() AS key")).rows[0]!.key,
        payload: {
          references: { commandId: command.commandId, prefix: saved.prefix, nextNumber: String(saved.nextNumber),
            revision: String(saved.revision) },
          classifications: { action: "financial", environment: "operational" },
        } }]);
      return { prefix: saved.prefix, nextNumber: Number(saved.nextNumber), highestIssued: Number(saved.highestIssued),
        revision: saved.revision };
    });
  }
}
