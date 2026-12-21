import { createHash, randomUUID } from "node:crypto";
import { money, moneyFromBigInt, quoteMaterialCosts, serializeMoney, type AcceptedBookLine, type MoneyV1, type PriceBookRate } from "@jobguard/core";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { PracticeAccessError } from "./practice-session.js";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

const uuid = z.uuid().transform(value => value.toLowerCase());

/** Q130 (DF-5): seed the materials list, with cost, from the job's exact accepted quote revision. Once per revision. */
export const materialSeedV1 = z.strictObject({ version: z.literal("v2-material-seed.v1"), commandId: uuid });
export const materialCostQueryV1 = z.strictObject({ version: z.literal("v2-material-cost-query.v1") });
export type MaterialSeedCommand = z.infer<typeof materialSeedV1>;

export class MaterialCostError extends Error {
  constructor(readonly code: "MATERIAL_COST_INVALID" | "MATERIAL_COST_EDITOR_REQUIRED" | "MATERIAL_COST_NO_ACCEPTED_QUOTE" |
    "MATERIAL_COST_COMMAND_CONFLICT") {
    super(code);
  }
}

/** The materials-list line a seed starts for an item the builder hasn't listed yet. */
export const SEEDED_MATERIAL_LINE_KEY = "from-quote";

type Unknown = { quoteLineId: string; scopeItemId: string; description: string; reason: string };
/** Codex round 3: every amount is the shared GBP Money v1 contract (AGENTS 5.5), checked on the way out. */
export type MaterialCostRow = { quoteLineId: string; scopeItemId: string; description: string; rateId: string;
  rateRevision: number; name: string; costPerUnit: MoneyV1; sellPerUnit: MoneyV1; quantity: string; unit: string | null;
  cost: MoneyV1; seededLineKey: string | null };
type StoredCostRow = Omit<MaterialCostRow, "costPerUnit" | "sellPerUnit" | "cost"> &
  { costPencePerUnit: number; sellPencePerUnit: number; costPence: string };
export type MaterialCostView = {
  jobId: string;
  acceptedQuoteRevisionId: string | null;
  seeded: boolean;
  costs: MaterialCostRow[];
  unknown: Unknown[];
  /** The sum of the costed lines only. A line whose cost can't be told is listed, never counted as zero. */
  totalCost: MoneyV1;
};

const costColumns = `c.quote_line_id AS "quoteLineId", c.scope_item_id AS "scopeItemId", l.description,
  c.rate_id AS "rateId", c.rate_revision AS "rateRevision", r.name, c.cost_pence_per_unit AS "costPencePerUnit",
  c.sell_pence_per_unit AS "sellPencePerUnit", c.quantity_decimal AS quantity, c.unit, c.cost_pence::text AS "costPence",
  c.seeded_line_key AS "seededLineKey"`;

/**
 * Builder-only. The signed-in person must be the firm's owner (app.v2_work_plan_editor) before anything is read.
 * Only the job's current accepted quote revision counts: a re-accepted job seeds its new revision on its own rows, and a
 * line already on the materials list is never added twice.
 */
export class MaterialCostRepository {
  constructor(private readonly pool: Pool) {}

  async read(context: VerifiedTenantContext, jobId: string, sessionId: string): Promise<MaterialCostView> {
    return withTenant(this.pool, context, async ({ $client: client }) => {
      await this.editor(client, sessionId);
      const accepted = await this.accepted(client, context.tenantId, jobId);
      return this.view(client, context.tenantId, jobId, accepted?.revisionId ?? null);
    });
  }

  async seed(context: VerifiedTenantContext, jobId: string, sessionId: string, input: MaterialSeedCommand): Promise<MaterialCostView> {
    const parsed = materialSeedV1.safeParse(input);
    if (!parsed.success) throw new MaterialCostError("MATERIAL_COST_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const editor = await this.editor(client, sessionId);
      const accepted = await this.accepted(client, context.tenantId, jobId);
      if (!accepted) throw new MaterialCostError("MATERIAL_COST_NO_ACCEPTED_QUOTE");
      // One seed per accepted revision: a race or a retry waits here and then finds the seed already made.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('v2_material_seed:' || $1 || ':' || $2))", [jobId, accepted.revisionId]);
      const { rows: [prior] } = await client.query<{ jobId: string; revisionId: string }>(`
        SELECT job_id AS "jobId", quote_revision_id AS "revisionId" FROM app.v2_material_seed WHERE command_id = $1`, [command.commandId]);
      if (prior && (prior.jobId !== jobId || prior.revisionId !== accepted.revisionId)) {
        throw new MaterialCostError("MATERIAL_COST_COMMAND_CONFLICT");
      }
      const { rows: [done] } = await client.query(`SELECT 1 FROM app.v2_material_seed
        WHERE (tenant_id, job_id, quote_revision_id) = ($1, $2, $3)`, [context.tenantId, jobId, accepted.revisionId]);
      if (done) return this.view(client, context.tenantId, jobId, accepted.revisionId);

      const { rows: stored } = await client.query<Omit<AcceptedBookLine, "unitRatePence"> & { unitRatePence: string }>(`
        SELECT l.id AS "quoteLineId", l.scope_item_id AS "scopeItemId", l.description, l.quantity_decimal AS quantity, l.unit,
          coalesce(l.category, '') AS trade, l.unit_rate_pence::text AS "unitRatePence"
        FROM app.quote_line l
        WHERE (l.tenant_id, l.job_id, l.quote_revision_id) = ($1, $2, $3)
          AND l.included AND l.rate_provenance = 'price_book' AND l.unit_rate_pence IS NOT NULL
        ORDER BY l.ordinal`, [context.tenantId, jobId, accepted.revisionId]);
      // A bigint price beyond any book rate still compares exactly: quote prices stay under 1e12 pence, a safe integer.
      const lines: AcceptedBookLine[] = stored.map(line => ({ ...line, unitRatePence: Number(line.unitRatePence) }));
      // The firm's book as it stood when the accepted revision was made: each rate at its latest revision by then.
      const { rows: book } = await client.query<PriceBookRate>(`
        SELECT "rateId", revision, kind, name, trade, unit, "pencePerUnit", "markupBasisPoints" FROM (
          SELECT DISTINCT ON (rate_id) rate_id AS "rateId", revision, kind, name, trade, unit, pence_per_unit AS "pencePerUnit",
            markup_basis_points AS "markupBasisPoints", retired
          FROM app.v2_price_book_rate WHERE recorded_at <= $1::timestamptz ORDER BY rate_id, revision DESC) asof
        WHERE NOT retired`, [accepted.createdAt]);
      // Every revision up to the save, so a line filled before a cost change that kept the sell price is not costed.
      const { rows: history } = await client.query<PriceBookRate>(`
        SELECT rate_id AS "rateId", revision, kind, name, trade, unit, pence_per_unit AS "pencePerUnit",
          markup_basis_points AS "markupBasisPoints"
        FROM app.v2_price_book_rate WHERE recorded_at <= $1::timestamptz AND NOT retired`, [accepted.createdAt]);
      const costs = quoteMaterialCosts(lines, book, history);
      const described = new Map(lines.map(line => [line.quoteLineId, line.description]));
      const unknown: Unknown[] = costs.flatMap(cost => cost.status === "unknown"
        ? [{ quoteLineId: cost.quoteLineId, scopeItemId: cost.scopeItemId, description: described.get(cost.quoteLineId)!, reason: cost.reason }]
        : []);
      // An item the builder already has on the materials list (or removed from it) gets its cost, not a second line.
      const { rows: listed } = await client.query<{ scopeItemId: string }>(`
        SELECT DISTINCT scope_item_id AS "scopeItemId" FROM app.v2_material_line WHERE (tenant_id, job_id) = ($1, $2)`,
      [context.tenantId, jobId]);
      const alreadyListed = new Set(listed.map(row => row.scopeItemId));

      await client.query(`INSERT INTO app.v2_material_seed (tenant_id, firm_key, job_id, quote_revision_id, command_id, unknown,
        actor_membership_id) VALUES ($1, app.current_firm_profile_key(), $2, $3, $4, $5, $6)`,
      [context.tenantId, jobId, accepted.revisionId, command.commandId, JSON.stringify(unknown), editor]);
      let seededLines = 0;
      for (const cost of costs) {
        if (cost.status !== "costed") continue;
        const seededLineKey = alreadyListed.has(cost.scopeItemId) ? null : SEEDED_MATERIAL_LINE_KEY;
        if (seededLineKey) {
          await client.query(`INSERT INTO app.v2_material_line (tenant_id, job_id, scope_item_id, line_key, expected_version,
            command_id, changes, actor_membership_id) VALUES ($1, $2, $3, $4, 0, $5, $6, $7)`,
          [context.tenantId, jobId, cost.scopeItemId, seededLineKey, lineCommandId(command.commandId, cost.quoteLineId),
            JSON.stringify({ product: cost.name }), editor]);
          alreadyListed.add(cost.scopeItemId);
          seededLines += 1;
        }
        await client.query(`INSERT INTO app.v2_material_cost (tenant_id, firm_key, job_id, quote_revision_id, quote_line_id,
          scope_item_id, rate_id, rate_revision, cost_pence_per_unit, sell_pence_per_unit, quantity_decimal, unit, cost_pence,
          seeded_line_key) VALUES ($1, app.current_firm_profile_key(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [context.tenantId, jobId, accepted.revisionId, cost.quoteLineId, cost.scopeItemId, cost.rateId, cost.rateRevision,
          cost.costPencePerUnit, cost.sellPencePerUnit, cost.quantity, cost.unit, cost.costPence, seededLineKey]);
      }
      const view = await this.view(client, context.tenantId, jobId, accepted.revisionId);
      await appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`,
        eventType: "v2.material_seed.recorded", subjectType: "job", subjectRef: jobId,
        payload: {
          references: { commandId: command.commandId, jobId, quoteRevisionId: accepted.revisionId,
            costedLines: String(view.costs.length), unknownLines: String(unknown.length), seededLines: String(seededLines) },
          // Costs are builder-only and stay out of the payload; only a digest of the total is kept.
          hashes: { totalCost: createHash("sha256").update(String(view.totalCost.pence)).digest("hex") },
          classifications: { action: "financial", environment: "operational" },
        } }]);
      return view;
    });
  }

  private async accepted(client: Pick<PoolClient, "query">, tenantId: string, jobId: string) {
    // Codex round 3: the revision's time stays PostgreSQL's own text (microseconds), never a JavaScript Date.
    const { rows: [job] } = await client.query<{ revisionId: string | null; createdAt: string | null }>(`
      SELECT r.id AS "revisionId", r.created_at::text AS "createdAt"
      FROM app.job j
      LEFT JOIN app.quote_document_version d ON (d.tenant_id, d.job_id, d.id) = (j.tenant_id, j.id, j.accepted_quote_version_id)
      LEFT JOIN app.quote_revision r ON (r.tenant_id, r.job_id, r.id) = (d.tenant_id, d.job_id, d.quote_revision_id)
      WHERE (j.tenant_id, j.id) = ($1, $2)`, [tenantId, jobId]);
    if (!job) throw new PracticeAccessError("NOT_FOUND");
    return job.revisionId && job.createdAt ? { revisionId: job.revisionId, createdAt: job.createdAt } : null;
  }

  private async view(client: Pick<PoolClient, "query">, tenantId: string, jobId: string, revisionId: string | null): Promise<MaterialCostView> {
    const empty = { jobId, acceptedQuoteRevisionId: revisionId, seeded: false, costs: [], unknown: [], totalCost: serializeMoney(money(0)) };
    if (!revisionId) return empty;
    const { rows: [seed] } = await client.query<{ unknown: Unknown[] }>(`SELECT unknown FROM app.v2_material_seed
      WHERE (tenant_id, job_id, quote_revision_id) = ($1, $2, $3)`, [tenantId, jobId, revisionId]);
    if (!seed) return empty;
    const { rows: stored } = await client.query<StoredCostRow>(`
      SELECT ${costColumns} FROM app.v2_material_cost c
      JOIN app.quote_line l ON (l.tenant_id, l.id) = (c.tenant_id, c.quote_line_id)
      JOIN app.v2_price_book_rate r ON (r.tenant_id, r.firm_key, r.rate_id, r.revision) = (c.tenant_id, c.firm_key, c.rate_id, c.rate_revision)
      WHERE (c.tenant_id, c.job_id, c.quote_revision_id) = ($1, $2, $3) ORDER BY l.ordinal`, [tenantId, jobId, revisionId]);
    const costs = stored.map(({ costPencePerUnit, sellPencePerUnit, costPence, ...row }) => ({ ...row,
      costPerUnit: serializeMoney(money(costPencePerUnit)), sellPerUnit: serializeMoney(money(sellPencePerUnit)),
      cost: serializeMoney(moneyFromBigInt(BigInt(costPence))) }));
    const totalCost = serializeMoney(moneyFromBigInt(stored.reduce((sum, cost) => sum + BigInt(cost.costPence), 0n)));
    return { jobId, acceptedQuoteRevisionId: revisionId, seeded: true, costs, unknown: seed.unknown, totalCost };
  }

  private async editor(client: Pick<PoolClient, "query">, sessionId: string): Promise<string> {
    const digest = createHash("sha256").update(sessionId).digest("hex");
    const editor = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [digest])
      .then(result => result.rows[0]?.id ?? null, (error: { code?: string }) => {
        if (error.code === "28000" || error.code === "42501") return null;
        throw error;
      });
    if (!editor) throw new MaterialCostError("MATERIAL_COST_EDITOR_REQUIRED");
    return editor;
  }
}

/** A stable command id for the materials-list line a seed starts, so the line is tied to the seed that made it. */
function lineCommandId(seedCommandId: string, quoteLineId: string): string {
  const hex = createHash("sha256").update(`v2-material-seed-line:${seedCommandId}:${quoteLineId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
