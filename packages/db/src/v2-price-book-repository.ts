import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { PRICE_BOOK_KINDS, PRICE_BOOK_MAX_MARKUP_BASIS_POINTS, PRICE_BOOK_MAX_PENCE, PRICE_BOOK_TRADES, PRICE_LIST_IMPORT_MAX_ROWS,
  priceBookRateKey, priceBookRateV1, type PriceBookRate } from "@jobguard/core";
import { appendAuditBatch } from "./audit.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

const uuid = z.uuid().transform(value => value.toLowerCase());

/** V2-Q92: one rate in the practice firm's price book. A new price, or taking a rate out, is the next revision. */
export const priceBookRateCommandV1 = z.strictObject({
  version: z.literal("price-book-rate.v1"),
  commandId: uuid,
  rateId: uuid,
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  kind: z.enum(PRICE_BOOK_KINDS),
  name: z.string().trim().min(1).max(100),
  trade: z.enum(PRICE_BOOK_TRADES),
  unit: z.string().trim().min(1).max(40),
  pencePerUnit: z.number().int().min(1).max(PRICE_BOOK_MAX_PENCE),
  markupBasisPoints: z.number().int().min(0).max(PRICE_BOOK_MAX_MARKUP_BASIS_POINTS).default(0),
  retired: z.boolean().default(false),
}).superRefine((command, issues) => {
  // The same rules the pricing reads: only a material has a markup, and labour is a day or hour rate.
  const { version: _version, commandId: _command, expectedRevision: _expected, retired: _retired, ...rate } = command;
  if (!priceBookRateV1.safeParse({ ...rate, revision: 1 }).success) issues.addIssue({ code: "custom", message: "Invalid rate" });
});
export const priceBookQueryV1 = z.strictObject({ version: z.literal("price-book-query.v1") });

const importedRateV1 = z.strictObject({
  kind: z.enum(PRICE_BOOK_KINDS),
  name: z.string().trim().min(1).max(100),
  trade: z.enum(PRICE_BOOK_TRADES),
  unit: z.string().trim().min(1).max(40),
  pencePerUnit: z.number().int().min(1).max(PRICE_BOOK_MAX_PENCE),
  markupBasisPoints: z.number().int().min(0).max(PRICE_BOOK_MAX_MARKUP_BASIS_POINTS),
}).refine(rate => priceBookRateV1.safeParse({ ...rate, rateId: "00000000-0000-4000-8000-000000000000", revision: 1 }).success,
  "Invalid rate");
/**
 * V2-Q127: the rows a builder confirmed from a price list preview, added as new rates in one go. `importId` names the
 * import: sending the same import again returns what it added and adds nothing more.
 */
export const priceBookImportCommandV1 = z.strictObject({
  version: z.literal("price-book-import.v1"),
  importId: uuid,
  rates: z.array(importedRateV1).min(1).max(PRICE_LIST_IMPORT_MAX_ROWS),
});
export type PriceBookImportCommand = z.input<typeof priceBookImportCommandV1>;

/** A uuid made from a digest, so each imported row has the same command and rate ids every time the import is sent. */
function derivedId(...parts: string[]): string {
  const hex = createHash("sha256").update(parts.join("\u0000")).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * H1 PB-06: the audit digest of one rate revision, HMAC-SHA256 keyed by the row's audit_salt (2326) over the same JSON
 * the unsalted digest used. Rate content has a small value space, so a plain digest let anyone holding the audit log
 * confirm a guessed price.
 */
export function rateAuditDigest(salt: string, rate: { kind: string; name: string; trade: string; unit: string; pencePerUnit: number;
  markupBasisPoints: number; retired: boolean }): string {
  const { kind, name, trade, unit, pencePerUnit, markupBasisPoints, retired } = rate;
  return createHmac("sha256", salt).update(JSON.stringify({ kind, name, trade, unit, pencePerUnit, markupBasisPoints, retired }))
    .digest("hex");
}

export type PriceBookRateCommand = z.input<typeof priceBookRateCommandV1>;
export type PriceBookEntry = PriceBookRate & { retired: boolean; actorMembershipId: string; recordedAt: Date };

export class PriceBookError extends Error {
  constructor(readonly code: "PRICE_BOOK_INVALID" | "PRICE_BOOK_VERSION_CONFLICT" | "PRICE_BOOK_COMMAND_CONFLICT" |
    "PRICE_BOOK_EDITOR_REQUIRED" | "PRICE_BOOK_IMPORT_DUPLICATE") {
    super(code);
  }
}

const columns = `rate_id AS "rateId", revision, kind, name, trade, unit, pence_per_unit AS "pencePerUnit",
  markup_basis_points AS "markupBasisPoints", retired, actor_membership_id AS "actorMembershipId", recorded_at AS "recordedAt"`;

export class PriceBookRepository {
  constructor(private readonly pool: Pool) {}

  /** The current revision of each of the signed-in firm's rates that is still in the book. */
  async list(context: VerifiedTenantContext): Promise<PriceBookEntry[]> {
    return withTenant(this.pool, context, async ({ $client }) => (await $client.query<PriceBookEntry>(`
      SELECT * FROM (SELECT DISTINCT ON (rate_id) ${columns} FROM app.v2_price_book_rate
        ORDER BY rate_id, revision DESC) current WHERE NOT retired`)).rows
      .sort((a, b) => a.trade.localeCompare(b.trade) || a.name.localeCompare(b.name) || a.rateId.localeCompare(b.rateId)));
  }

  async record(context: VerifiedTenantContext, sessionId: string, input: PriceBookRateCommand): Promise<PriceBookEntry> {
    const parsed = priceBookRateCommandV1.safeParse(input);
    if (!parsed.success) throw new PriceBookError("PRICE_BOOK_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const digest = createHash("sha256").update(sessionId).digest("hex");
      // The signed-in person's membership, resolved from their verified credential and bound firm.
      const { rows: [editor] } = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [digest]);
      if (!editor?.id) throw new PriceBookError("PRICE_BOOK_EDITOR_REQUIRED");

      // Serialise commands for one rate so a race resolves to one revision.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('v2_price_book_rate:' || $1))", [command.rateId]);
      const receipt = await this.replay(client, editor.id, command);
      if (receipt) return receipt;
      const { rows: [head] } = await client.query<{ revision: number }>(
        "SELECT max(revision) AS revision FROM app.v2_price_book_rate WHERE rate_id = $1", [command.rateId]);
      if ((head?.revision ?? 0) !== command.expectedRevision) throw new PriceBookError("PRICE_BOOK_VERSION_CONFLICT");

      const saved = await client.query<PriceBookEntry & { auditSalt: string }>(`
        INSERT INTO app.v2_price_book_rate (tenant_id, firm_key, rate_id, revision, previous_revision, command_id,
          kind, name, trade, unit, pence_per_unit, markup_basis_points, retired, actor_membership_id)
        VALUES ($1, app.current_firm_profile_key(), $2, $3::int + 1, nullif($3::int, 0), $4, $5, $6, $7, $8, $9, $10, $11, $12)
        RETURNING ${columns}, audit_salt AS "auditSalt"`, [context.tenantId, command.rateId, command.expectedRevision, command.commandId,
        command.kind, command.name, command.trade, command.unit, command.pencePerUnit, command.markupBasisPoints,
        command.retired, editor.id])
        .catch((error: { code?: string }) => {
          // A rateId another firm holds is refused as stale, never revealed.
          if (error.code === "23505") throw new PriceBookError("PRICE_BOOK_VERSION_CONFLICT");
          throw error;
        });
      const { auditSalt, ...entry } = saved.rows[0]!;
      // A replay returned above, so each recorded rate appends exactly one event in this transaction.
      await appendAuditBatch(database, [this.event(editor.id, command, entry.revision, auditSalt)]);
      return entry;
    });
  }

  /**
   * V2-Q127: adds every confirmed row of a price list as a new rate, all or nothing, in one transaction. The rows are
   * checked again here, whatever the screen showed: a row that is already in the book, or two rows that are the same
   * price, refuse the whole import (PRICE_BOOK_IMPORT_DUPLICATE) and nothing is added. Each row's command and rate ids
   * come from the firm, the import and the row's place, so a resend replays (same rows, same person) or is refused.
   */
  async importRates(context: VerifiedTenantContext, sessionId: string, input: PriceBookImportCommand): Promise<PriceBookEntry[]> {
    const parsed = priceBookImportCommandV1.safeParse(input);
    if (!parsed.success) throw new PriceBookError("PRICE_BOOK_INVALID");
    const { importId, rates } = parsed.data;
    const keys = rates.map(rate => priceBookRateKey(rate));
    if (new Set(keys).size !== keys.length) throw new PriceBookError("PRICE_BOOK_IMPORT_DUPLICATE");
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const digest = createHash("sha256").update(sessionId).digest("hex");
      const { rows: [editor] } = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [digest]);
      if (!editor?.id) throw new PriceBookError("PRICE_BOOK_EDITOR_REQUIRED");
      const firm = (await client.query<{ firm: string }>("SELECT app.current_firm_profile_key() AS firm")).rows[0]!.firm;
      // One import at a time per firm, so two imports (or an import and its resend) never both pass the duplicate check.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('v2_price_book_import:' || $1))", [firm]);
      const commands = rates.map((rate, row) => ({ version: "price-book-rate.v1" as const, expectedRevision: 0, retired: false, ...rate,
        unit: rate.unit.toLowerCase(),
        commandId: derivedId("v2-price-book-import", "command", firm, importId, String(row)),
        rateId: derivedId("v2-price-book-import", "rate", firm, importId, String(row)) }));

      const replayed: (PriceBookEntry | null)[] = [];
      for (const command of commands) replayed.push(await this.replay(client, editor.id, command));
      if (replayed.some(Boolean)) {
        // A resend: every row must be the one this import already added, by the same person.
        if (!replayed.every(Boolean)) throw new PriceBookError("PRICE_BOOK_COMMAND_CONFLICT");
        // ...and no more: a resend that leaves off the import's last rows is a different import, not a replay.
        const next = derivedId("v2-price-book-import", "command", firm, importId, String(commands.length));
        if ((await client.query("SELECT 1 FROM app.v2_price_book_rate WHERE command_id = $1", [next])).rowCount) {
          throw new PriceBookError("PRICE_BOOK_COMMAND_CONFLICT");
        }
        return replayed as PriceBookEntry[];
      }
      const current = (await client.query<{ kind: PriceBookEntry["kind"]; name: string; trade: PriceBookEntry["trade"]; unit: string }>(`
        SELECT kind, name, trade, unit FROM (SELECT DISTINCT ON (rate_id) kind, name, trade, unit, retired FROM app.v2_price_book_rate
          ORDER BY rate_id, revision DESC) current WHERE NOT retired`)).rows;
      const inBook = new Set(current.map(rate => priceBookRateKey(rate)));
      if (keys.some(key => inBook.has(key))) throw new PriceBookError("PRICE_BOOK_IMPORT_DUPLICATE");

      const added: PriceBookEntry[] = [], salts: string[] = [];
      for (const command of commands) {
        const saved = await client.query<PriceBookEntry & { auditSalt: string }>(`
          INSERT INTO app.v2_price_book_rate (tenant_id, firm_key, rate_id, revision, previous_revision, command_id,
            kind, name, trade, unit, pence_per_unit, markup_basis_points, retired, actor_membership_id)
          VALUES ($1, app.current_firm_profile_key(), $2, 1, NULL, $3, $4, $5, $6, $7, $8, $9, false, $10)
          RETURNING ${columns}, audit_salt AS "auditSalt"`, [context.tenantId, command.rateId, command.commandId, command.kind, command.name, command.trade,
          command.unit, command.pencePerUnit, command.markupBasisPoints, editor.id])
          .catch((error: { code?: string }) => {
            if (error.code === "23505") throw new PriceBookError("PRICE_BOOK_COMMAND_CONFLICT");
            throw error;
          });
        const { auditSalt, ...entry } = saved.rows[0]!;
        added.push(entry);
        salts.push(auditSalt);
      }
      await appendAuditBatch(database, commands.map((command, i) => this.event(editor.id!, command, 1, salts[i]!, importId)));
      return added;
    });
  }

  private event(actor: string, command: z.output<typeof priceBookRateCommandV1>, revision: number, salt: string, importId?: string) {
    const { kind, name, trade, unit, pencePerUnit, markupBasisPoints, retired } = command;
    return { id: randomUUID(), version: "audit.v1" as const, actorRef: `membership:${actor}`,
      eventType: "v2.price_book.rate_recorded", subjectType: "price_book_rate", subjectRef: command.rateId,
      payload: {
        references: { commandId: command.commandId, rateId: command.rateId,
          expectedRevision: String(command.expectedRevision), revision: String(revision), ...(importId ? { importId } : {}) },
        // The firm's own prices stay out of the payload. Their digest is keyed by the rate row's own random audit_salt
        // (2326), so holding the audit log alone can't confirm a guessed price; the row's holder can recompute it.
        hashes: { rateKeyed: rateAuditDigest(salt, { kind, name, trade, unit, pencePerUnit, markupBasisPoints, retired }) },
        classifications: { action: "operational" as const },
      } };
  }

  private async replay(client: PoolClient, actor: string, command: z.output<typeof priceBookRateCommandV1>) {
    const { rows: [receipt] } = await client.query<PriceBookEntry & { matches: boolean }>(`
      SELECT ${columns}, (rate_id, revision - 1, kind, name, trade, unit, pence_per_unit, markup_basis_points, retired,
        actor_membership_id) IS NOT DISTINCT FROM
        ($2::uuid, $3::int, $4::text, $5::text, $6::text, $7::text, $8::int, $9::int, $10::boolean, $11::uuid) AS matches
      FROM app.v2_price_book_rate WHERE command_id = $1
    `, [command.commandId, command.rateId, command.expectedRevision, command.kind, command.name, command.trade, command.unit,
      command.pencePerUnit, command.markupBasisPoints, command.retired, actor]);
    if (!receipt) return null;
    const { matches, ...saved } = receipt;
    if (!matches) throw new PriceBookError("PRICE_BOOK_COMMAND_CONFLICT");
    return saved;
  }
}
