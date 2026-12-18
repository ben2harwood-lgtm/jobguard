import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";

const uuid = z.uuid().transform(value => value.toLowerCase());

/** Q129 (DF-4): a crew record's cost day-rate, whole pence ex-VAT. A change is the next revision of the same crewId. */
export const crewCostRateV1 = z.strictObject({
  version: z.literal("crew-cost-rate.v1"),
  commandId: uuid,
  crewId: uuid,
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  dayRatePence: z.number().int().min(0).max(10_000_000),
});
export const crewCostRateQueryV1 = z.strictObject({ version: z.literal("crew-cost-rate-query.v1") });
export type CrewCostRateCommand = z.infer<typeof crewCostRateV1>;
export type CrewCostRate = { crewId: string; revision: number; dayRatePence: number; recordedAt: Date };

export class CrewCostRateError extends Error {
  constructor(readonly code: "CREW_COST_RATE_INVALID" | "CREW_COST_RATE_VERSION_CONFLICT" | "CREW_COST_RATE_COMMAND_CONFLICT" |
    "CREW_COST_RATE_EDITOR_REQUIRED" | "CREW_CONTACT_UNAVAILABLE") {
    super(code);
  }
}

const columns = `crew_id AS "crewId", revision, day_rate_pence::int AS "dayRatePence", recorded_at AS "recordedAt"`;

/** The current day-rate of each crew record of the bound firm, as whole-pence strings, for exact sums. */
const crewUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Current day rates by crew id. A plan assignee that is not a crew record id has no rate (it shows as unrated), never an error. */
export async function currentCrewDayRates(client: Pick<PoolClient, "query">, assignees: readonly string[]): Promise<Map<string, string>> {
  const crewIds = assignees.filter(ref => crewUuid.test(ref));
  if (!crewIds.length) return new Map();
  const { rows } = await client.query<{ crew_id: string; pence: string }>(`
    SELECT DISTINCT ON (crew_id) crew_id, day_rate_pence::text AS pence FROM app.v2_crew_cost_rate
    WHERE crew_id = ANY($1::uuid[]) ORDER BY crew_id, revision DESC`, [crewIds]);
  return new Map(rows.map(row => [row.crew_id, row.pence]));
}

/**
 * Builder-only. Every read and write first resolves the signed-in person as the firm's owner
 * (app.v2_work_plan_editor of their own linked credential); anyone else is refused before a rate is read.
 */
export class CrewCostRateRepository {
  constructor(private readonly pool: Pool) {}

  async list(context: VerifiedTenantContext, sessionId: string): Promise<CrewCostRate[]> {
    return withTenant(this.pool, context, async ({ $client: client }) => {
      await this.editor(client, sessionId);
      return (await client.query<CrewCostRate>(`SELECT DISTINCT ON (crew_id) ${columns} FROM app.v2_crew_cost_rate
        ORDER BY crew_id, revision DESC`)).rows;
    });
  }

  async record(context: VerifiedTenantContext, sessionId: string, input: CrewCostRateCommand): Promise<CrewCostRate> {
    const parsed = crewCostRateV1.safeParse(input);
    if (!parsed.success) throw new CrewCostRateError("CREW_COST_RATE_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const editor = await this.editor(client, sessionId);
      // Serialise commands for one crew record so a race resolves to one revision.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('v2_crew_cost_rate:' || $1))", [command.crewId]);
      const receipt = await this.replay(client, editor, command);
      if (receipt) return receipt;
      const { rows: [head] } = await client.query<{ revision: number | null }>(
        "SELECT max(revision) AS revision FROM app.v2_crew_cost_rate WHERE crew_id = $1", [command.crewId]);
      if ((head?.revision ?? 0) !== command.expectedRevision) throw new CrewCostRateError("CREW_COST_RATE_VERSION_CONFLICT");
      const saved = await client.query<CrewCostRate>(`
        INSERT INTO app.v2_crew_cost_rate (tenant_id, firm_key, crew_id, revision, previous_revision, command_id,
          day_rate_pence, actor_membership_id)
        VALUES ($1, app.current_firm_profile_key(), $2, $3::int + 1, nullif($3::int, 0), $4, $5, $6)
        RETURNING ${columns}`, [context.tenantId, command.crewId, command.expectedRevision, command.commandId,
        command.dayRatePence, editor])
        .catch((error: { code?: string }) => {
          // Another firm's crew record (or none) is refused as unavailable, never revealed.
          if (error.code === "23503") throw new CrewCostRateError("CREW_CONTACT_UNAVAILABLE");
          if (error.code === "23505") throw new CrewCostRateError("CREW_COST_RATE_VERSION_CONFLICT");
          throw error;
        });
      const rate = saved.rows[0]!;
      await this.audit(database, editor, command, rate.revision);
      return rate;
    });
  }

  private async editor(client: Pick<PoolClient, "query">, sessionId: string): Promise<string> {
    const digest = createHash("sha256").update(sessionId).digest("hex");
    const editor = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [digest])
      .then(result => result.rows[0]?.id ?? null, (error: { code?: string }) => {
        if (error.code === "28000" || error.code === "42501") return null;
        throw error;
      });
    if (!editor) throw new CrewCostRateError("CREW_COST_RATE_EDITOR_REQUIRED");
    return editor;
  }

  private audit(database: TenantTransaction, actor: string, command: CrewCostRateCommand, revision: number) {
    return appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor}`,
      eventType: "v2.crew_cost_rate.recorded", subjectType: "crew_contact", subjectRef: command.crewId,
      payload: {
        references: { commandId: command.commandId, crewId: command.crewId, revision: String(revision) },
        // The rate itself is builder-only and stays out of the payload; only its digest is kept.
        hashes: { rate: createHash("sha256").update(String(command.dayRatePence)).digest("hex") },
        classifications: { action: "financial", environment: "operational" },
      } }]);
  }

  private async replay(client: Pick<PoolClient, "query">, actor: string, command: CrewCostRateCommand) {
    const { rows: [receipt] } = await client.query<CrewCostRate & { matches: boolean }>(`
      SELECT ${columns}, (crew_id, revision - 1, day_rate_pence, actor_membership_id)
        IS NOT DISTINCT FROM ($2::uuid, $3::int, $4::bigint, $5::uuid) AS matches
      FROM app.v2_crew_cost_rate WHERE command_id = $1`,
    [command.commandId, command.crewId, command.expectedRevision, command.dayRatePence, actor]);
    if (!receipt) return null;
    const { matches, ...saved } = receipt;
    if (!matches) throw new CrewCostRateError("CREW_COST_RATE_COMMAND_CONFLICT");
    return saved;
  }
}
