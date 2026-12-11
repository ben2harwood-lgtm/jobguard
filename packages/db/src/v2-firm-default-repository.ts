import { createHash, randomUUID } from "node:crypto";
import { PRICE_BOOK_MAX_MARKUP_BASIS_POINTS } from "@jobguard/core";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";

/**
 * Q147 (DF-16): the firm's own defaults. They only pre-fill a form the builder still saves (a new price-book material's
 * markup, a new payment schedule's deposit); nothing reads them to change an issued or saved figure. A change is the
 * firm's next revision. VAT status and number stay in Q133's firm VAT registration.
 */
export const firmDefaultV1 = z.strictObject({
  version: z.literal("v2-firm-default.v1"),
  commandId: z.uuid().transform(value => value.toLowerCase()),
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  markupBasisPoints: z.number().int().min(0).max(PRICE_BOOK_MAX_MARKUP_BASIS_POINTS),
  depositBasisPoints: z.number().int().min(1).max(10_000).nullable(),
  daysToPay: z.number().int().min(0).max(365).nullable(),
});
export const firmDefaultQueryV1 = z.strictObject({ version: z.literal("v2-firm-default-query.v1") });
export type FirmDefaultCommand = z.input<typeof firmDefaultV1>;
export type FirmDefault = { revision: number; markupBasisPoints: number; depositBasisPoints: number | null;
  daysToPay: number | null; recordedAt: Date };
/** No row yet: revision 0, and nothing to pre-fill. */
export type FirmDefaultView = { defaults: FirmDefault | null };

export class FirmDefaultError extends Error {
  constructor(readonly code: "FIRM_DEFAULT_INVALID" | "FIRM_DEFAULT_VERSION_CONFLICT" | "FIRM_DEFAULT_COMMAND_CONFLICT" |
    "FIRM_DEFAULT_EDITOR_REQUIRED") {
    super(code);
  }
}

const columns = `revision, markup_basis_points AS "markupBasisPoints", deposit_basis_points AS "depositBasisPoints",
  days_to_pay AS "daysToPay", recorded_at AS "recordedAt"`;

/** Builder-only: every read and write first resolves the signed-in person as the bound firm's owner. */
export class FirmDefaultRepository {
  constructor(private readonly pool: Pool) {}

  async read(context: VerifiedTenantContext, sessionId: string): Promise<FirmDefaultView> {
    return withTenant(this.pool, context, async ({ $client: client }) => {
      await this.editor(client, sessionId);
      return { defaults: await current(client) };
    });
  }

  async record(context: VerifiedTenantContext, sessionId: string, input: FirmDefaultCommand): Promise<FirmDefaultView> {
    const parsed = firmDefaultV1.safeParse(input);
    if (!parsed.success) throw new FirmDefaultError("FIRM_DEFAULT_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const editor = await this.editor(client, sessionId);
      // One firm's changes queue here, so a double press or a race resolves to one revision.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('v2_firm_default:' || app.current_firm_profile_key()))");
      const { rows: [receipt] } = await client.query<FirmDefault & { matches: boolean }>(`
        SELECT ${columns}, (revision - 1, markup_basis_points, deposit_basis_points, days_to_pay, actor_membership_id)
          IS NOT DISTINCT FROM ($2::int, $3::int, $4::int, $5::int, $6::uuid) AS matches
        FROM app.v2_firm_default WHERE command_id = $1`,
      [command.commandId, command.expectedRevision, command.markupBasisPoints, command.depositBasisPoints, command.daysToPay, editor]);
      if (receipt) {
        const { matches, ...saved } = receipt;
        if (!matches) throw new FirmDefaultError("FIRM_DEFAULT_COMMAND_CONFLICT");
        return { defaults: saved };
      }
      if (((await current(client))?.revision ?? 0) !== command.expectedRevision) throw new FirmDefaultError("FIRM_DEFAULT_VERSION_CONFLICT");
      const { rows: [saved] } = await client.query<FirmDefault>(`
        INSERT INTO app.v2_firm_default (tenant_id, firm_key, revision, previous_revision, command_id, markup_basis_points,
          deposit_basis_points, days_to_pay, actor_membership_id)
        VALUES ($1, app.current_firm_profile_key(), $2::int + 1, nullif($2::int, 0), $3, $4, $5, $6, $7)
        RETURNING ${columns}`, [context.tenantId, command.expectedRevision, command.commandId, command.markupBasisPoints,
        command.depositBasisPoints, command.daysToPay, editor])
        .catch((error: { code?: string }) => {
          // The same command id used by another firm (hidden by its firm lock) or a revision race: refused, never shown.
          if (error.code === "23505") throw new FirmDefaultError("FIRM_DEFAULT_VERSION_CONFLICT");
          throw error;
        });
      await this.audit(database, editor, command.commandId, saved!.revision);
      return { defaults: saved! };
    });
  }

  private async editor(client: Pick<PoolClient, "query">, sessionId: string): Promise<string> {
    const digest = createHash("sha256").update(sessionId).digest("hex");
    const editor = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [digest])
      .then(result => result.rows[0]?.id ?? null, (error: { code?: string }) => {
        if (error.code === "28000" || error.code === "42501") return null;
        throw error;
      });
    if (!editor) throw new FirmDefaultError("FIRM_DEFAULT_EDITOR_REQUIRED");
    return editor;
  }

  private async audit(database: TenantTransaction, actor: string, commandId: string, revision: number) {
    const firmKey = (await database.$client.query<{ key: string }>("SELECT app.current_firm_profile_key() AS key")).rows[0]!.key;
    return appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor}`,
      eventType: "v2.firm_default.recorded", subjectType: "firm_profile", subjectRef: firmKey,
      payload: {
        references: { commandId, revision: String(revision) },
        classifications: { action: "financial", environment: "operational" },
      } }]);
  }
}

async function current(client: Pick<PoolClient, "query">): Promise<FirmDefault | null> {
  const { rows: [row] } = await client.query<FirmDefault>(`SELECT ${columns} FROM app.v2_firm_default ORDER BY revision DESC LIMIT 1`);
  return row ?? null;
}
