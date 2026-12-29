import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
const supplierText = z.string().trim().refine(value => !value.includes("\0"));
const optional = (max: number) => supplierText.max(max).transform(value => value || null).nullable().optional();

/** Q146 DF-15: one supplier the firm saves once. A correction or removal is the next revision of the same supplierId. */
export const supplierV1 = z.strictObject({
  version: z.literal("supplier.v1"),
  commandId: uuid,
  supplierId: uuid,
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  displayName: supplierText.min(1).max(100),
  branch: optional(100),
  // Practice data only: a reserved .invalid address, as on crew contacts.
  orderEmail: z.string().trim().toLowerCase().max(200).transform(value => value || null)
    .pipe(z.string().regex(/^[a-z0-9._+-]{1,64}@([a-z0-9-]{1,63}\.)*invalid$/u).nullable()).nullable().optional(),
  accountNumber: z.string().trim().max(40).transform(value => value || null)
    .pipe(z.string().regex(/^[A-Za-z0-9]([A-Za-z0-9 /-]{0,38}[A-Za-z0-9])?$/u).nullable()).nullable().optional(),
  trades: z.array(supplierText.min(1).max(60)).max(12)
    .refine(list => new Set(list.map(trade => trade.toLowerCase())).size === list.length, "repeated trade"),
  removed: z.boolean().optional(),
}).refine(command => !command.removed || command.expectedRevision > 0, "a new supplier cannot be a removal");
export const supplierQueryV1 = z.strictObject({ version: z.literal("supplier-query.v1") });

export type SupplierCommand = z.input<typeof supplierV1>;
type ParsedSupplier = z.output<typeof supplierV1>;
export type Supplier = {
  supplierId: string; revision: number; displayName: string; branch: string | null; orderEmail: string | null;
  accountNumber: string | null; trades: string[]; removed: boolean; actorMembershipId: string; recordedAt: Date;
};

export class SupplierError extends Error {
  constructor(readonly code: "SUPPLIER_INVALID" | "SUPPLIER_VERSION_CONFLICT" | "SUPPLIER_COMMAND_CONFLICT" |
    "SUPPLIER_EDITOR_REQUIRED") {
    super(code);
  }
}

const columns = `supplier_id AS "supplierId", revision, display_name AS "displayName", branch, order_email AS "orderEmail",
  account_number AS "accountNumber", trades, removed, actor_membership_id AS "actorMembershipId", recorded_at AS "recordedAt"`;

export class SupplierRepository {
  constructor(private readonly pool: Pool) {}

  /** The current revision of each supplier on the signed-in firm's list. Removed suppliers are left out. */
  async list(context: VerifiedTenantContext): Promise<Supplier[]> {
    return withTenant(this.pool, context, async ({ $client }) => (await $client.query<Supplier>(`
      SELECT * FROM (SELECT DISTINCT ON (supplier_id) ${columns} FROM app.v2_supplier
        ORDER BY supplier_id, revision DESC) current WHERE NOT removed`)).rows
      .sort((a, b) => a.displayName.localeCompare(b.displayName, "en-GB") || a.supplierId.localeCompare(b.supplierId)));
  }

  async record(context: VerifiedTenantContext, sessionId: string, input: SupplierCommand): Promise<Supplier> {
    const parsed = supplierV1.safeParse(input);
    if (!parsed.success) throw new SupplierError("SUPPLIER_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const digest = createHash("sha256").update(sessionId).digest("hex");
      // The signed-in person's membership, resolved from their verified credential and bound firm.
      const { rows: [editor] } = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [digest]);
      if (!editor?.id) throw new SupplierError("SUPPLIER_EDITOR_REQUIRED");

      // Serialise commands for one supplier so a race resolves to one revision.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('v2_supplier:' || $1))", [command.supplierId]);
      const receipt = await this.replay(client, editor.id, command);
      if (receipt) return receipt;
      const { rows: [head] } = await client.query<{ revision: number }>(
        "SELECT max(revision) AS revision FROM app.v2_supplier WHERE supplier_id = $1", [command.supplierId]);
      if ((head?.revision ?? 0) !== command.expectedRevision) throw new SupplierError("SUPPLIER_VERSION_CONFLICT");

      const saved = await client.query<Supplier>(`
        INSERT INTO app.v2_supplier (tenant_id, firm_key, supplier_id, revision, previous_revision, command_id,
          display_name, branch, order_email, account_number, trades, removed, actor_membership_id)
        VALUES ($1, app.current_firm_profile_key(), $2, $3::int + 1, nullif($3::int, 0), $4, $5, $6, $7, $8, $9, $10, $11)
        ON CONFLICT (tenant_id, firm_key, command_id) DO NOTHING
        RETURNING ${columns}`, [context.tenantId, command.supplierId, command.expectedRevision, command.commandId,
        command.displayName, command.branch ?? null, command.orderEmail ?? null, command.accountNumber ?? null,
        command.trades, command.removed ?? false, editor.id])
        .catch((error: { code?: string }) => {
          // A supplierId another firm holds is refused as stale, never revealed.
          if (error.code === "23505") throw new SupplierError("SUPPLIER_VERSION_CONFLICT");
          throw error;
        });
      const supplier = saved.rows[0];
      // A different supplier can claim this command after our replay check.
      if (!supplier) throw new SupplierError("SUPPLIER_COMMAND_CONFLICT");
      // A replay returned above, so each recorded supplier appends exactly one event in this transaction.
      await this.audit(database, editor.id, command, supplier.revision);
      return supplier;
    });
  }

  private audit(database: TenantTransaction, actor: string, command: ParsedSupplier, revision: number) {
    const { displayName, branch, orderEmail, accountNumber, trades, removed } = command;
    return appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor}`,
      eventType: command.removed ? "v2.supplier.removed" : "v2.supplier.recorded", subjectType: "supplier",
      subjectRef: command.supplierId,
      payload: {
        references: { commandId: command.commandId, supplierId: command.supplierId,
          expectedRevision: String(command.expectedRevision), revision: String(revision) },
        // Name, email and account number stay out of the payload; only their digest is kept.
        hashes: { supplier: createHash("sha256").update(JSON.stringify({ displayName, branch: branch ?? null,
          orderEmail: orderEmail ?? null, accountNumber: accountNumber ?? null, trades, removed: removed ?? false }))
          .digest("hex") },
        classifications: { action: "operational" },
      } }]);
  }

  private async replay(client: PoolClient, actor: string, command: ParsedSupplier) {
    const { rows: [receipt] } = await client.query<Supplier & { matches: boolean }>(`
      SELECT ${columns}, (supplier_id, revision - 1, display_name, branch, order_email, account_number, trades, removed,
          actor_membership_id)
        IS NOT DISTINCT FROM ($2::uuid, $3::int, $4::text, $5::text, $6::text, $7::text, $8::text[], $9::boolean, $10::uuid)
        AS matches
      FROM app.v2_supplier WHERE command_id = $1
    `, [command.commandId, command.supplierId, command.expectedRevision, command.displayName, command.branch ?? null,
      command.orderEmail ?? null, command.accountNumber ?? null, command.trades, command.removed ?? false, actor]);
    if (!receipt) return null;
    const { matches, ...saved } = receipt;
    if (!matches) throw new SupplierError("SUPPLIER_COMMAND_CONFLICT");
    return saved;
  }
}
