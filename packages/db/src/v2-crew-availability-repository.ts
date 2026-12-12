import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { appendAuditBatch, type AuditEventInput } from "./audit.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { crewEditor } from "./v2-crew-contact-repository.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
// A calendar date that exists (2026-02-30 is refused), as YYYY-MM-DD.
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u)
  .refine(value => { const date = new Date(`${value}T00:00:00Z`); return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value); });

/**
 * V2-DF-3. The whole availability of one crew record: its working days (ISO weekdays, 1 = Monday) and its days off.
 * A change sends the whole availability again as the next revision. Days are stored sorted and without repeats.
 */
export const crewAvailabilityV1 = z.strictObject({
  version: z.literal("crew-availability.v1"),
  commandId: uuid,
  crewId: uuid,
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  workingDays: z.array(z.number().int().min(1).max(7)).max(7)
    .refine(days => new Set(days).size === days.length),
  daysOff: z.array(isoDate).max(366).refine(days => new Set(days).size === days.length),
});
export const crewAvailabilityQueryV1 = z.strictObject({ version: z.literal("crew-availability-query.v1") });

export type CrewAvailabilityCommand = z.infer<typeof crewAvailabilityV1>;
export type CrewAvailability = {
  crewId: string; revision: number; workingDays: number[]; daysOff: string[]; actorMembershipId: string; recordedAt: Date;
};
export type CrewAway = "day_off" | "not_working_day";

export class CrewAvailabilityError extends Error {
  constructor(readonly code: "CREW_AVAILABILITY_INVALID" | "CREW_AVAILABILITY_VERSION_CONFLICT" |
    "CREW_AVAILABILITY_COMMAND_CONFLICT" | "CREW_AVAILABILITY_CREW_NOT_FOUND" | "CREW_AVAILABILITY_EDITOR_REQUIRED") {
    super(code);
  }
}

/**
 * Pure. Why a crew member is away on a day, or null. No availability set means never away: nothing is guessed.
 * A listed day off wins over a working day. The weekday is the calendar date's own, with no time zone involved.
 */
export function crewAway(availability: Pick<CrewAvailability, "workingDays" | "daysOff"> | null | undefined,
  date: string): CrewAway | null {
  if (!availability || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) return null;
  if (availability.daysOff.includes(date)) return "day_off";
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
  return availability.workingDays.includes(weekday) ? null : "not_working_day";
}

const normalise = (command: CrewAvailabilityCommand) => ({
  ...command,
  workingDays: [...command.workingDays].sort((a, b) => a - b),
  daysOff: [...command.daysOff].sort(),
});

const columns = `crew_id AS "crewId", revision, working_days::int[] AS "workingDays",
  ARRAY(SELECT to_char(d, 'YYYY-MM-DD') FROM unnest(days_off) d ORDER BY d) AS "daysOff",
  actor_membership_id AS "actorMembershipId", recorded_at AS "recordedAt"`;

export class CrewAvailabilityRepository {
  constructor(private readonly pool: Pool) {}

  /** The current availability of each of the signed-in firm's crew records that has any. */
  async list(context: VerifiedTenantContext): Promise<CrewAvailability[]> {
    return withTenant(this.pool, context, ({ $client }) => this.listIn($client));
  }

  /** The same read inside the caller's transaction, optionally for some crew records only. */
  async listIn(client: PoolClient, crewIds?: readonly string[]): Promise<CrewAvailability[]> {
    const { rows } = await client.query<CrewAvailability>(`
      SELECT DISTINCT ON (crew_id) ${columns} FROM app.v2_crew_availability
      WHERE $1::uuid[] IS NULL OR crew_id = ANY($1::uuid[])
      ORDER BY crew_id, revision DESC`, [crewIds ? [...crewIds] : null]);
    return rows;
  }

  async record(context: VerifiedTenantContext, sessionId: string, input: CrewAvailabilityCommand): Promise<CrewAvailability> {
    if (!crewAvailabilityV1.safeParse(input).success) throw new CrewAvailabilityError("CREW_AVAILABILITY_INVALID");
    return withTenant(this.pool, context, async database => {
      const editor = await crewEditor(database.$client, sessionId).catch(() => {
        throw new CrewAvailabilityError("CREW_AVAILABILITY_EDITOR_REQUIRED");
      });
      return this.recordIn(database, context.tenantId, editor, input);
    });
  }

  /**
   * One crew-availability.v1 command inside the caller's transaction (the DF-3 import sets working days with it).
   * With `events`, the audit event is collected for the caller to append once after all its writes (AGENTS 5.4).
   */
  async recordIn(database: TenantTransaction, tenantId: string, editor: string,
    input: CrewAvailabilityCommand, events?: AuditEventInput[]): Promise<CrewAvailability> {
    const parsed = crewAvailabilityV1.safeParse(input);
    if (!parsed.success) throw new CrewAvailabilityError("CREW_AVAILABILITY_INVALID");
    const command = normalise(parsed.data);
    const { $client: client } = database;
    // Serialise commands for one crew record's availability so a race resolves to one revision.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('v2_crew_availability:' || $1))", [command.crewId]);
    const receipt = await this.replay(client, editor, command);
    if (receipt) return receipt;
    // Row security shows only the bound firm's crew, so another firm's crew record reads as not found.
    const { rows: [crew] } = await client.query("SELECT 1 FROM app.v2_crew_contact WHERE crew_id = $1 AND revision = 1",
      [command.crewId]);
    if (!crew) throw new CrewAvailabilityError("CREW_AVAILABILITY_CREW_NOT_FOUND");
    const { rows: [head] } = await client.query<{ revision: number | null }>(
      "SELECT max(revision) AS revision FROM app.v2_crew_availability WHERE crew_id = $1", [command.crewId]);
    if ((head?.revision ?? 0) !== command.expectedRevision) {
      throw new CrewAvailabilityError("CREW_AVAILABILITY_VERSION_CONFLICT");
    }
    const saved = await client.query<CrewAvailability>(`
      INSERT INTO app.v2_crew_availability (tenant_id, firm_key, crew_id, revision, previous_revision, command_id,
        working_days, days_off, actor_membership_id)
      VALUES ($1, app.current_firm_profile_key(), $2, $3::int + 1, nullif($3::int, 0), $4, $5::smallint[], $6::date[], $7)
      RETURNING ${columns}`, [tenantId, command.crewId, command.expectedRevision, command.commandId,
      command.workingDays, command.daysOff, editor])
      .catch((error: { code?: string }) => {
        // A command id or revision the bound firm can't see is refused as stale, never revealed.
        if (error.code === "23505") throw new CrewAvailabilityError("CREW_AVAILABILITY_VERSION_CONFLICT");
        if (error.code === "23503") throw new CrewAvailabilityError("CREW_AVAILABILITY_CREW_NOT_FOUND");
        throw error;
      });
    const availability = saved.rows[0]!;
    // A replay returned above, so each recorded availability appends exactly one event in this transaction.
    const event = this.event(editor, command, availability.revision);
    if (events) events.push(event); else await appendAuditBatch(database, [event]);
    return availability;
  }

  private event(actor: string, command: CrewAvailabilityCommand, revision: number): AuditEventInput {
    const { workingDays, daysOff } = command;
    // The crew record is the subject, so 2106 resolves the event to the crew record's firm.
    return { id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor}`,
      eventType: "v2.crew_availability.recorded", subjectType: "crew_contact", subjectRef: command.crewId,
      payload: {
        references: { commandId: command.commandId, crewId: command.crewId,
          expectedRevision: String(command.expectedRevision), revision: String(revision) },
        // The days stay out of the payload; only their digest is kept.
        hashes: { availability: createHash("sha256").update(JSON.stringify({ workingDays, daysOff })).digest("hex") },
        classifications: { action: "operational" },
      } };
  }

  private async replay(client: PoolClient, actor: string, command: CrewAvailabilityCommand) {
    const { rows: [receipt] } = await client.query<CrewAvailability & { matches: boolean }>(`
      SELECT ${columns}, (crew_id, revision - 1, working_days, days_off, actor_membership_id)
        IS NOT DISTINCT FROM ($2::uuid, $3::int, $4::smallint[], $5::date[], $6::uuid) AS matches
      FROM app.v2_crew_availability WHERE command_id = $1
    `, [command.commandId, command.crewId, command.expectedRevision, command.workingDays, command.daysOff, actor]);
    if (!receipt) return null;
    const { matches, ...saved } = receipt;
    if (!matches) throw new CrewAvailabilityError("CREW_AVAILABILITY_COMMAND_CONFLICT");
    return saved;
  }
}
