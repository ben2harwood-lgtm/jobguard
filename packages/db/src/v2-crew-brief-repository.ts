import { createHash, randomUUID } from "node:crypto";
import type { PoolClient, Pool } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { PracticeAccessError } from "./practice-session.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { splashbackDecoratingTemplate } from "./v2-splashback-decorating-template.js";
import { isStaged, workPlanTemplates } from "./v2-work-plan-templates.js";
import { applyWorkPlanEdits, type WorkPlanEditRow, type WorkPlanScopeRow, type WorkPlanTask } from "./v2-work-plan-edits.js";
import type { WorkPlanTemplate } from "./v2-work-plan-repository.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
export const crewBriefTrade = z.string().trim().min(1).max(100).refine(text => !text.includes("\0"));
const trade = crewBriefTrade;

// The brief carries structured fields only: the template's own task names, the trade, a quantity with a known unit,
// dates, an access window in a fixed form, crew names and picked photos. No quote-line or scope wording reaches it,
// so a price written into that wording can't either. This is a deliberate scope cut: the brief no longer reads free
// text and pattern-matches prices out of it.
// Measurement and count units a quantity may carry. Any other unit (a currency, "m² @ £5") leaves both out.
const UNITS = new Set(["mm", "cm", "m", "m2", "m²", "sq m", "m3", "m³", "lm", "linear m", "kg", "t", "l", "litre", "litres",
  "each", "item", "items", "nr", "no.", "unit", "units", "roll", "rolls", "tile", "tiles", "sheet", "sheets", "bag", "bags",
  "length", "lengths", "point", "points", "door", "doors", "window", "windows", "room", "rooms"]);
// The rate baseline's spellings of a unit (packages/core rate-baseline) read as their canonical unit first, so
// "6 metre" and "6 m" reach the crew the same way (desktop P2 on 56f57715).
const UNIT_ALIASES: Record<string, string> = { metre: "m", metres: "m", meter: "m", meters: "m", "m²": "m2",
  "sq m": "m2", "m³": "m3", ea: "each", unit: "each", hr: "hour", hrs: "hour", hour: "hour", hours: "hour" };
const UNITS_KNOWN = new Set([...UNITS, "hour"]);
const measured = (quantity: string | null, unit: string | null) => {
  const plain = unit?.trim().toLowerCase();
  const canonical = plain == null ? null : UNIT_ALIASES[plain] ?? plain;
  return quantity != null && canonical != null && UNITS_KNOWN.has(canonical)
    ? { quantity, unit: canonical } : { quantity: null, unit: null };
};
// A task assigned to a crew record shows this fixed label with the record's id (ownerRef). A crew record's display
// name is still typed text, so "Tess two hundred pounds a day" would reach the crew (desktop P1 on 56f57715).
const OWNER_LABEL = "Assigned crew member";
// The access window in a fixed form: days, part of day or a 24-hour time range, up to four parts
// ("Weekdays 08:30 to 16:00", "Mondays to Fridays mornings only; Saturdays 09:00 to 12:00").
const DAY = String.raw`(?:mon|tues|wednes|thurs|fri|satur|sun)days?`;
const DAYS = String.raw`(?:weekdays|weekends|any\s+weekday|any\s+day|every\s+day|${DAY}(?:\s+(?:to|-|–)\s+${DAY})?)`;
const PART = String.raw`(?:mornings?|afternoons?|evenings?|all\s+day)(?:\s+only)?`;
const TIME = String.raw`(?:[01]\d|2[0-3]):[0-5]\d`;
const SPAN = String.raw`${TIME}\s+to\s+${TIME}`;
const SEGMENT = String.raw`(?:${DAYS}|${PART}|${SPAN})(?:\s+(?:${PART}|${SPAN}))?`;
const ACCESS_WINDOW = new RegExp(String.raw`^${SEGMENT}(?:[,;]\s+${SEGMENT}){0,3}$`, "iu");
export const isAccessWindow = (text: string) => ACCESS_WINDOW.test(text);
// A custom task's own title is the builder's wording (an extra's or a quote line's), so the crew sees a fixed name.
const CUSTOM_TITLE = "Planned task";
// The crew sees a trade by its template name; a trade the builder typed on the plan is shown by a fixed name.
const TRADE_FALLBACK = "Trade on the plan";
export const CREW_BRIEF_CONTENT_VERSION = "v2-crew-brief.v4";
// A stored brief made before the current contract (an earlier content version, or an access window saved before the
// fixed form) is kept, but its content is not handed back: it has to be made again (desktop P2 on 9bcbfc14).
// Exported so a reader of stored brief content (the crew translation) applies the same rule.
export const briefMeetsContract = (content: CrewBriefContent | null) =>
  content?.version === CREW_BRIEF_CONTENT_VERSION && isAccessWindow(content.accessWindow);
// Only the brief's own refusals mean the plan no longer produces it; any other failure is raised, not shown as stale.
const staleOnly = (error: unknown) => { if (error instanceof CrewBriefError) return null; throw error; };
export const crewBriefQueryV1 = z.strictObject({
  version: z.literal("v2-crew-brief-query.v1"),
  trade: trade.optional(),
});
// The command's shape before the access-window form is checked: an exact replay of a command saved before the fixed
// form finds its receipt first (desktop P2 on 56f57715).
const crewBriefCommandShape = z.strictObject({
  version: z.literal("v2-crew-brief-command.v1"),
  commandId: uuid,
  // The plan's stored trade, exactly: it selects the tasks. The crew sees a label for it (TRADE_FALLBACK).
  trade,
  expectedVersion: z.number().int().min(0).max(2_147_483_646),
  accessWindow: z.string().trim().min(1).max(200),
  photoIds: z.array(uuid).max(20).refine(ids => new Set(ids).size === ids.length),
});
export const crewBriefCommandV1 = crewBriefCommandShape.extend({
  // Days and times in a fixed form, never free wording.
  accessWindow: z.string().trim().min(1).max(200).refine(isAccessWindow),
});

export type CrewBriefQuery = z.infer<typeof crewBriefQueryV1>;
export type CrewBriefCommand = z.infer<typeof crewBriefCommandV1>;

// Everything a trade receives. Built only from structured plan fields and the builder's chosen access window and
// photos: no quote-line wording, price, value or finding source.
export type CrewBriefContent = {
  version: typeof CREW_BRIEF_CONTENT_VERSION;
  // The template's trade name, or TRADE_FALLBACK for a trade typed on the plan.
  trade: string;
  quoteRevisionId: string;
  accessWindow: string;
  tasks: {
    position: number;
    scopeItemId: string;
    // The plan task's key, so progress against this brief can name the exact task.
    taskKey: string;
    title: string;
    scope: { quantity: string | null; unit: string | null };
    durationMinutes: number;
    visit: string | null;
    owner: string | null;
    // C3C's linked crew record, only when the task is assigned to one (older briefs stay byte-identical).
    ownerRef?: string;
    // The plan flags a task whose approved variation changed after the builder planned it; the brief
    // keeps that flag until the builder re-plans the task (older briefs stay byte-identical).
    needsReview?: true;
    proofNeeded: string[];
  }[];
  photos: { evidenceId: string; scopeItemId: string | null; contentType: string }[];
  proofNeeded: string[];
};

export type CrewBrief = {
  trade: string;
  version: number;
  commandId: string;
  actorMembershipId: string;
  recordedAt: Date;
  // Null for a stored brief that fails the current contract; regenerationRequired then says to make it again.
  content: CrewBriefContent | null;
  regenerationRequired?: true;
};

export class CrewBriefError extends Error {
  constructor(readonly code: "CREW_BRIEF_INVALID_QUERY" | "CREW_BRIEF_INVALID_COMMAND" | "CREW_BRIEF_EDITOR_REQUIRED" |
    "CREW_BRIEF_ACCEPTED_PLAN_REQUIRED" | "CREW_BRIEF_TEMPLATE_UNAVAILABLE" | "CREW_BRIEF_TRADE_NOT_FOUND" |
    "CREW_BRIEF_PHOTO_NOT_FOUND" | "CREW_BRIEF_VERSION_CONFLICT" | "CREW_BRIEF_COMMAND_CONFLICT" |
    "CREW_BRIEF_OUT_OF_DATE") {
    super(code);
  }
}

type PlanKey = [tenantId: string, jobId: string, quoteRevisionId: string];
type BriefRow = Omit<CrewBrief, "content"> & { content: CrewBriefContent; accessWindow: string; photoIds: string[];
  expectedVersion: number };
type Receipt = { trade: string; expectedVersion: number; accessWindow: string; photoIds: string[];
  actorMembershipId: string; briefVersion: number };

const briefColumns = `trade, expected_version + 1 AS version, expected_version AS "expectedVersion",
  command_id AS "commandId", actor_membership_id AS "actorMembershipId", recorded_at AS "recordedAt",
  access_window AS "accessWindow", content,
  ARRAY(SELECT p.evidence_id::text FROM app.v2_crew_brief_photo p
    WHERE (p.tenant_id, p.job_id, p.trade, p.expected_version) = (b.tenant_id, b.job_id, b.trade, b.expected_version)
    ORDER BY p.position) AS "photoIds"`;

// Stored content comes back from jsonb with its keys reordered; compare by value.
const canonical = (value: unknown): string => Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
  : value && typeof value === "object" ? `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`
  : JSON.stringify(value);

const publicBrief = ({ accessWindow: _a, photoIds: _p, expectedVersion: _e, ...brief }: BriefRow): CrewBrief =>
  briefMeetsContract(brief.content) ? brief : { ...brief, content: null, regenerationRequired: true };

const LEFT_FOR_BUILDER = new Set<CrewBriefError["code"]>(["CREW_BRIEF_ACCEPTED_PLAN_REQUIRED", "CREW_BRIEF_TEMPLATE_UNAVAILABLE",
  "CREW_BRIEF_TRADE_NOT_FOUND", "CREW_BRIEF_PHOTO_NOT_FOUND", "CREW_BRIEF_OUT_OF_DATE", "CREW_BRIEF_VERSION_CONFLICT"]);

/**
 * The customer quote page's per-job advisory lock (2103, key 387), taken only once the job is visible to the bound firm,
 * so another firm can never queue behind it. Anything that later locks the job row and then its quote draft takes this
 * first, in the page's own order: advisory lock, job, draft.
 */
export async function lockCustomerPage(client: PoolClient, tenantId: string, jobId: string) {
  const { rowCount } = await client.query("SELECT 1 FROM app.job WHERE (tenant_id, id) = ($1, $2)", [tenantId, jobId]);
  if (!rowCount) throw new PracticeAccessError("NOT_FOUND");
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text || ':' || $2::uuid::text, 387))", [tenantId, jobId]);
}

export class CrewBriefRepository {
  constructor(private readonly pool: Pool, private readonly template: WorkPlanTemplate = splashbackDecoratingTemplate) {}

  // Latest brief per trade, marked current when the plan would still produce the same brief.
  read(context: VerifiedTenantContext, jobId: string, query: CrewBriefQuery) {
    return withTenant(this.pool, context, ({ $client }) => this.readOn($client, context.tenantId, jobId, query.trade ?? null));
  }

  // The same read on a caller's open transaction, so a command holding the job lock can check freshness on its own
  // connection (D4B translation, desktop Codex P1 at e73d5b9).
  async readOn($client: PoolClient, tenantId: string, jobId: string, trade: string | null) {
    await this.requireJob($client, tenantId, jobId);
    // B-06: generation takes FOR UPDATE on this draft. Keep it from replacing the selected brief during rebuild.
    await $client.query("SELECT 1 FROM app.quote_draft WHERE (tenant_id, job_id) = ($1, $2) FOR SHARE", [tenantId, jobId]);
    const { rows } = await $client.query<BriefRow>(`
      SELECT DISTINCT ON (trade) ${briefColumns} FROM app.v2_crew_brief b
      WHERE (tenant_id, job_id) = ($1, $2) AND ($3::text IS NULL OR trade = $3)
      ORDER BY trade, expected_version DESC
    `, [tenantId, jobId, trade]);
    const tasks = rows.length ? await this.planTasks($client, tenantId, jobId).catch(staleOnly) : null;
    return Promise.all(rows.map(async row => {
      const rebuilt = tasks && await this.compose($client, tasks, row.trade, row.accessWindow, row.photoIds)
        .catch(staleOnly);
      const shown = publicBrief(row);
      return { ...shown, current: shown.content !== null && rebuilt !== null && canonical(rebuilt) === canonical(row.content) };
    }));
  }

  /** H1 B-02: whether D4 would brief this job now, so the briefs card offers Make brief only when it can succeed. */
  lifecycle(context: VerifiedTenantContext, jobId: string) {
    return withTenant(this.pool, context, async ({ $client }) => {
      await this.requireJob($client, context.tenantId, jobId);
      const head = await this.head($client, context.tenantId, jobId);
      return { accepted: head?.accepted === true, closed: head?.closed === true };
    });
  }

  async generate(context: VerifiedTenantContext, jobId: string, sessionId: string, input: CrewBriefCommand) {
    const parsed = crewBriefCommandShape.safeParse(input);
    if (!parsed.success) throw new CrewBriefError("CREW_BRIEF_INVALID_COMMAND");
    return withTenant(this.pool, context, database => this.generateIn(database, context, jobId, sessionId, parsed.data));
  }

  /**
   * V2-E6: make the latest brief for one trade again, with its own access window and photos, inside a transaction
   * that just moved plan tasks. No brief for the trade, or one that fails the current contract, is left for the
   * builder (null). So is a brief that no longer rebuilds (a photo was invalidated, the trade left the plan).
   */
  async refreshIn(database: TenantTransaction, context: VerifiedTenantContext, jobId: string, sessionId: string,
    trade: string, commandId: string) {
    const { rows: [latest] } = await database.$client.query<BriefRow>(`
      SELECT ${briefColumns} FROM app.v2_crew_brief b WHERE (tenant_id, job_id, trade) = ($1, $2, $3)
      ORDER BY expected_version DESC LIMIT 1
    `, [context.tenantId, jobId, trade]);
    if (!latest || !briefMeetsContract(latest.content)) return null;
    try {
      return await this.generateIn(database, context, jobId, sessionId, { version: "v2-crew-brief-command.v1", commandId,
        trade, expectedVersion: latest.version, accessWindow: latest.accessWindow, photoIds: latest.photoIds });
    } catch (error) {
      // Only refusals raised before any write (no SQL error has aborted the transaction).
      if (error instanceof CrewBriefError && LEFT_FOR_BUILDER.has(error.code)) return null;
      throw error;
    }
  }

  private async generateIn(database: TenantTransaction, context: VerifiedTenantContext, jobId: string, sessionId: string,
    command: z.infer<typeof crewBriefCommandShape>) {
    {
      const { $client } = database;
      const digest = createHash("sha256").update(sessionId).digest("hex");
      const { rows: [actor] } = await $client.query<{ id: string | null }>(
        "SELECT app.v2_work_plan_editor($1) AS id", [digest],
      );
      if (!actor?.id) throw new CrewBriefError("CREW_BRIEF_EDITOR_REQUIRED");
      // Serialise with plan edits and quote saves on the same job.
      await this.requireJob($client, context.tenantId, jobId, true);

      // The command id is the tenant's, not the job's: a retry of the same command against another job conflicts.
      const { rows: [prior] } = await $client.query<Receipt & { jobId: string }>(`
        SELECT job_id::text AS "jobId", trade, expected_version AS "expectedVersion", access_window AS "accessWindow",
          photo_ids::text[] AS "photoIds", actor_membership_id AS "actorMembershipId", brief_version AS "briefVersion"
        FROM app.v2_crew_brief_command WHERE (tenant_id, command_id) = ($1, $2)
      `, [context.tenantId, command.commandId]);
      if (prior) {
        if (prior.jobId !== jobId.toLowerCase() || prior.actorMembershipId !== actor.id || prior.trade !== command.trade ||
          prior.expectedVersion !== command.expectedVersion || prior.accessWindow !== command.accessWindow ||
          JSON.stringify(prior.photoIds) !== JSON.stringify(command.photoIds)) {
          throw new CrewBriefError("CREW_BRIEF_COMMAND_CONFLICT");
        }
        return publicBrief((await this.revision($client, context.tenantId, jobId, prior.trade, prior.briefVersion))!);
      }
      // A new command needs the fixed form.
      if (!isAccessWindow(command.accessWindow)) throw new CrewBriefError("CREW_BRIEF_INVALID_COMMAND");

      const { rows: [latest] } = await $client.query<BriefRow>(`
        SELECT ${briefColumns} FROM app.v2_crew_brief b WHERE (tenant_id, job_id, trade) = ($1, $2, $3)
        ORDER BY expected_version DESC LIMIT 1
      `, [context.tenantId, jobId, command.trade]);
      if ((latest?.version ?? 0) !== command.expectedVersion) throw new CrewBriefError("CREW_BRIEF_VERSION_CONFLICT");

      const tasks = await this.planTasks($client, context.tenantId, jobId);
      const content = await this.compose($client, tasks, command.trade, command.accessWindow, command.photoIds);
      const key = [context.tenantId, jobId, command.trade, command.expectedVersion];
      // Generating the same brief again keeps the one current brief.
      const unchanged = latest && canonical(latest.content) === canonical(content);
      if (!unchanged) {
        const { rowCount } = await $client.query(`
          INSERT INTO app.v2_crew_brief (tenant_id, job_id, trade, expected_version, command_id, quote_revision_id,
            access_window, content, actor_membership_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING
        `, [...key, command.commandId, content.quoteRevisionId, command.accessWindow, JSON.stringify(content), actor.id]);
        if (!rowCount) throw new CrewBriefError("CREW_BRIEF_VERSION_CONFLICT");
        await $client.query(`
          INSERT INTO app.v2_crew_brief_photo (tenant_id, job_id, trade, expected_version, position, evidence_id)
          SELECT $1, $2, $3, $4, photo.position, photo.id
          FROM unnest($5::uuid[]) WITH ORDINALITY AS photo(id, position)
        `, [...key, command.photoIds]);
      }
      const briefVersion = unchanged ? latest!.expectedVersion : command.expectedVersion;
      // A concurrent use of the same command id on another job waits here and then conflicts, rolling this back.
      await $client.query(`
        INSERT INTO app.v2_crew_brief_command (tenant_id, job_id, command_id, trade, expected_version, access_window,
          photo_ids, brief_version, actor_membership_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      `, [context.tenantId, jobId, command.commandId, command.trade, command.expectedVersion, command.accessWindow,
        command.photoIds, briefVersion, actor.id]).catch((error: { code?: string; constraint?: string }) => {
        if (error.code === "23505" && error.constraint === "v2_crew_brief_command_once") throw new CrewBriefError("CREW_BRIEF_COMMAND_CONFLICT");
        throw error;
      });
      // A replay returned above, so each recorded command appends exactly one event in this transaction.
      await this.audit(database, actor.id, jobId, command, content, briefVersion, unchanged ? "unchanged" : "created");
      return publicBrief((await this.revision($client, context.tenantId, jobId, command.trade, briefVersion))!);
    }
  }

  private audit(database: TenantTransaction, actor: string, jobId: string, command: CrewBriefCommand,
    content: CrewBriefContent, briefVersion: number, outcome: "created" | "unchanged") {
    const sha = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : canonical(value)).digest("hex");
    // Identifiers and counts only; the free-text trade, access window and brief content are hashed.
    return appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor}`,
      eventType: "v2_crew_brief.generated", subjectType: "job", subjectRef: jobId.toLowerCase(),
      payload: {
        references: { commandId: command.commandId, quoteRevisionId: content.quoteRevisionId,
          expectedVersion: String(command.expectedVersion), briefVersion: String(briefVersion + 1), outcome,
          taskCount: String(content.tasks.length), photoCount: String(command.photoIds.length) },
        hashes: { trade: sha(command.trade), accessWindow: sha(command.accessWindow), content: sha(content) },
        classifications: { action: "operational" },
      } }]);
  }

  private async requireJob(client: PoolClient, tenantId: string, jobId: string, lock = false) {
    if (lock) {
      // D4 (2251): hold the job row FOR SHARE until commit. A cancelled acceptance or a closure takes it FOR UPDATE,
      // so it either waits for this brief, or commits first and every read below sees it. The job comes first; quote
      // saves lock the draft and then only take KEY SHARE on the job, which FOR SHARE does not block.
      // Desktop Codex P2 at c60d7796: the customer's quote page (2103) takes job and draft FOR SHARE and later upgrades
      // the job to FOR UPDATE, all under its per-job advisory lock. Taking that lock first queues this brief behind the
      // whole page transaction, so neither can hold a lock the other waits for.
      await lockCustomerPage(client, tenantId, jobId);
      try { await client.query("SELECT app.v2_job_share_lock($1, $2)", [tenantId, jobId]); }
      catch (error) {
        if ((error as { code?: string }).code === "42501") throw new PracticeAccessError("NOT_FOUND");
        throw error;
      }
      await client.query("SELECT 1 FROM app.quote_draft WHERE (tenant_id, job_id) = ($1, $2) FOR UPDATE", [tenantId, jobId]);
    }
    const { rowCount } = await client.query("SELECT 1 FROM app.job WHERE (tenant_id, id) = ($1, $2)", [tenantId, jobId]);
    if (!rowCount) throw new PracticeAccessError("NOT_FOUND");
  }

  private async revision(client: PoolClient, tenantId: string, jobId: string, trade: string, version: number) {
    const { rows: [row] } = await client.query<BriefRow>(`
      SELECT ${briefColumns} FROM app.v2_crew_brief b WHERE (tenant_id, job_id, trade, expected_version) = ($1, $2, $3, $4)
    `, [tenantId, jobId, trade, version]);
    return row;
  }

  // The accepted plan's tasks, approved extras included, with every builder edit applied. This reads only
  // identifiers, scope wording, edits and whether an approved change adds work: never an amount.
  // The accepted plan's anchor, and whether D4 briefs this job now: an active acceptance (or a started job) and not closed.
  private async head(client: PoolClient, tenantId: string, jobId: string) {
    const { rows: [head] } = await client.query<{ quoteRevisionId: string | null; templateKey: string | null; accepted: boolean; closed: boolean }>(`
      SELECT q.quote_revision_id AS "quoteRevisionId", p.template_key AS "templateKey",
        (a.id IS NOT NULL OR j.accepted_quote_version_id IS NOT NULL) AS accepted,
          -- A job whose latest closed/reopened event is a closure briefs no crew (as v2-plan-clashes reads it).
          COALESCE((SELECT w.kind FROM app.job_work_state_event w WHERE (w.tenant_id, w.job_id) = (j.tenant_id, j.id)
            AND w.kind IN ('closed', 'reopened') ORDER BY w.sequence DESC LIMIT 1), 'reopened') = 'closed' AS closed
      FROM app.job j
      LEFT JOIN app.job_activation a ON (a.tenant_id, a.job_id) = (j.tenant_id, j.id)
      LEFT JOIN app.quote_document_version q ON (q.tenant_id, q.job_id, q.id) = (j.tenant_id, j.id,
        COALESCE(a.accepted_document_id, j.accepted_quote_version_id, (
          SELECT x.document_id FROM app.quote_acceptance x WHERE (x.tenant_id, x.job_id) = (j.tenant_id, j.id)
          ORDER BY x.recorded_at DESC, x.document_version DESC, x.id DESC LIMIT 1
        )))
      LEFT JOIN app.v2_work_plan p ON (p.tenant_id, p.job_id, p.quote_revision_id) = (j.tenant_id, j.id, q.quote_revision_id)
      WHERE (j.tenant_id, j.id) = ($1, $2)
    `, [tenantId, jobId]);
    return head;
  }

  private async planTasks(client: PoolClient, tenantId: string, jobId: string) {
    const head = await this.head(client, tenantId, jobId);
    // A cancelled acceptance still anchors the plan, but a crew is only briefed while the job has an active
    // acceptance or has started: after cancellation the kept brief reads as out of date and can't be exported.
    if (!head?.quoteRevisionId || !head.templateKey || !head.accepted || head.closed) throw new CrewBriefError("CREW_BRIEF_ACCEPTED_PLAN_REQUIRED");
    // V2-SQ-F: a stored plan reads through the template its row names, as the work plan does.
    const template = head.templateKey === this.template.key ? this.template : workPlanTemplates.get(head.templateKey);
    if (!template) throw new CrewBriefError("CREW_BRIEF_TEMPLATE_UNAVAILABLE");
    const key: PlanKey = [tenantId, jobId, head.quoteRevisionId];

    const { rows: scope } = await client.query<WorkPlanScopeRow>(`
      SELECT l.scope_item_id, jsonb_build_object('description', l.description, 'category', l.category,
        'quantity', l.quantity_decimal, 'unit', l.unit) AS source, t.template_task_key
      FROM app.quote_line l LEFT JOIN app.v2_work_plan_task t
        USING (tenant_id, job_id, quote_revision_id, scope_item_id)
      WHERE (l.tenant_id, l.job_id, l.quote_revision_id) = ($1, $2, $3) AND l.included
      ORDER BY CASE WHEN $4::boolean THEN t.position END NULLS LAST, l.ordinal, t.position
    `, [...key, isStaged(template)]);
    // A staged template (trades.v1) keeps the plan's stage order across scope items, as loadTasks does.
    const base = scope.flatMap((row, index): WorkPlanTask[] => {
      if (row.template_task_key === null) return [];
      const task = template.tasks.find(entry => entry.key === row.template_task_key);
      if (!task) throw new CrewBriefError("CREW_BRIEF_TEMPLATE_UNAVAILABLE");
      const { category: _category, stage: _stage, ...details } = task as typeof task & { stage?: number };
      return [{ ...details, position: index + 1, scopeItemId: row.scope_item_id,
        dependsOn: task.dependsOn.map(templateTaskKey => ({ scopeItemId: row.scope_item_id, templateTaskKey })) }];
    });
    // Approved extras on their own scope items join the plan after the quote lines, by the plan's own rule.
    // Only the sign of an approved change decides whether it is work to plan; no amount leaves the query.
    const { rows: approved } = await client.query<{ scopeItemId: string; source: WorkPlanScopeRow["source"];
      addition: boolean; onQuote: boolean; createdAt: Date; variationId: string }>(`
      SELECT DISTINCT ON (a.variation_id) r.scope_item_id AS "scopeItemId", r.signed_delta_pence > 0 AS addition,
        jsonb_build_object('description', r.description, 'category', p.category,
          'quantity', r.quantity_decimal, 'unit', r.unit) AS source,
        EXISTS (SELECT FROM app.quote_line q WHERE (q.tenant_id, q.job_id, q.quote_revision_id, q.scope_item_id)
          = ($1, $2, $3, r.scope_item_id)) AS "onQuote",
        v.created_at AS "createdAt", a.variation_id AS "variationId"
      FROM app.variation_approval a JOIN app.variation_revision r
        ON (r.tenant_id, r.job_id, r.variation_id, r.id, r.revision, r.content_hash)
         = (a.tenant_id, a.job_id, a.variation_id, a.revision_id, a.revision, a.content_hash)
      JOIN app.variation v ON (v.tenant_id, v.job_id, v.id) = (a.tenant_id, a.job_id, a.variation_id)
      LEFT JOIN app.quote_line p ON (p.tenant_id, p.job_id, p.quote_revision_id, p.scope_item_id)
        = (v.tenant_id, v.job_id, $3, v.lineage_parent_scope_item_id)
      WHERE (a.tenant_id, a.job_id) = ($1, $2) AND r.signed_delta_pence = a.signed_delta_pence
      ORDER BY a.variation_id, a.revision DESC
    `, key);
    const seen = new Set<string>();
    const extras: WorkPlanScopeRow[] = approved.filter(row => !row.onQuote)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.variationId < b.variationId ? -1 : 1))
      .filter(row => !seen.has(row.scopeItemId) && seen.add(row.scopeItemId))
      .filter(row => row.addition)
      .map(row => ({ scope_item_id: row.scopeItemId, source: row.source, template_task_key: null }));
    // Extras expand through the stored plan's own template, as approvedScope does.
    const extraTasks = extras.flatMap(row => template.tasks.filter(task => task.category === row.source.category)
      .map(({ category: _category, stage: _stage, ...task }: typeof template.tasks[number] & { stage?: number }): WorkPlanTask => ({ ...task, scopeItemId: row.scope_item_id, position: 0,
        dependsOn: task.dependsOn.map(templateTaskKey => ({ scopeItemId: row.scope_item_id, templateTaskKey })) })))
      .map((task, index) => ({ ...task, position: base.length + index + 1 }));
    const { rows: edits } = await client.query<WorkPlanEditRow>(`
      WITH RECURSIVE history AS (
        SELECT quote_revision_id, previous_plan_revision_id, 0 AS distance FROM app.v2_work_plan
        WHERE (tenant_id, job_id, quote_revision_id) = ($1, $2, $3)
        UNION ALL
        SELECT p.quote_revision_id, p.previous_plan_revision_id, h.distance + 1
        FROM history h JOIN app.v2_work_plan p ON (p.tenant_id, p.job_id, p.quote_revision_id)
          = ($1, $2, h.previous_plan_revision_id)
      )
      SELECT e.scope_item_id, e.template_task_key, e.quote_revision_id, e.changes, CASE WHEN e.variation_revision_id IS NULL
        THEN jsonb_build_object('description', l.description, 'category', l.category, 'quantity', l.quantity_decimal, 'unit', l.unit)
        ELSE jsonb_build_object('description', r.description, 'category', p.category, 'quantity', r.quantity_decimal, 'unit', r.unit)
        END AS source
      FROM history h JOIN app.v2_work_plan_edit e ON (e.tenant_id, e.job_id, e.quote_revision_id) = ($1, $2, h.quote_revision_id)
      LEFT JOIN app.quote_line l ON e.variation_revision_id IS NULL AND (l.tenant_id, l.job_id, l.quote_revision_id, l.scope_item_id)
        = (e.tenant_id, e.job_id, e.quote_revision_id, e.scope_item_id)
      LEFT JOIN app.variation_revision r ON (r.tenant_id, r.job_id, r.id) = (e.tenant_id, e.job_id, e.variation_revision_id)
      LEFT JOIN app.variation v ON (v.tenant_id, v.job_id, v.id) = (r.tenant_id, r.job_id, r.variation_id)
      LEFT JOIN app.quote_line p ON (p.tenant_id, p.job_id, p.quote_revision_id, p.scope_item_id)
        = (e.tenant_id, e.job_id, e.quote_revision_id, v.lineage_parent_scope_item_id)
      WHERE l.scope_item_id IS NOT NULL OR r.id IS NOT NULL
      ORDER BY h.distance DESC, e.expected_version
    `, key);
    const { tasks, sources } = applyWorkPlanEdits([...scope, ...extras], [...base, ...extraTasks], edits);
    return { tenantId, jobId, quoteRevisionId: head.quoteRevisionId, template, tasks, sources };
  }

  private async compose(client: PoolClient, plan: Awaited<ReturnType<CrewBriefRepository["planTasks"]>>,
    trade: string, accessWindow: string, photoIds: string[]): Promise<CrewBriefContent> {
    // An access window saved before the fixed form (for example "Key deposit GBP20") no longer rebuilds, so its
    // brief reads stale and can't be exported.
    if (!isAccessWindow(accessWindow)) throw new CrewBriefError("CREW_BRIEF_OUT_OF_DATE");
    const tasks = plan.tasks.filter(task => task.trade === trade);
    if (!tasks.length) throw new CrewBriefError("CREW_BRIEF_TRADE_NOT_FOUND");
    const { rows: found } = await client.query<CrewBriefContent["photos"][number]>(`
      SELECT o.id AS "evidenceId", o.scope_item_id AS "scopeItemId", o.content_type AS "contentType"
      FROM app.evidence_object o JOIN app.job j ON (j.tenant_id, j.id) = (o.tenant_id, o.job_id)
      WHERE o.tenant_id = $1 AND o.job_id = $2 AND o.id = ANY($3::uuid[])
        AND o.kind = 'original' AND o.content_type LIKE 'image/%'
        -- A site photo only: a certificate or other document stored as an image is not a photo for the crew.
        AND o.evidence_type = ANY(ARRAY['site_photo', 'pre_cover_photo', 'completion_photo', 'excavation_photo'])
        -- A photo marked wrong subject, revoked or failing verification is no longer evidence: it can't be
        -- picked, and a brief that holds one no longer rebuilds, so it reads as out of date.
        AND NOT EXISTS (SELECT FROM app.evidence_invalidation i WHERE (i.tenant_id, i.evidence_id) = (o.tenant_id, o.id))
    `, [plan.tenantId, plan.jobId, photoIds]);
    const photos = photoIds.map(id => found.find(photo => photo.evidenceId === id));
    if (photos.some(photo => !photo)) throw new CrewBriefError("CREW_BRIEF_PHOTO_NOT_FOUND");
    const owner = (task: (typeof tasks)[number]) => task.assigneeRef ? OWNER_LABEL : null;
    // A template task's own name; a custom task's title is the quote line's wording, so it gets a fixed one.
    const title = (key: string) => plan.template.tasks.find(entry => entry.key === key)?.title ?? CUSTOM_TITLE;
    return {
      version: CREW_BRIEF_CONTENT_VERSION,
      trade: plan.template.tasks.some(entry => entry.trade === trade) ? trade : TRADE_FALLBACK, quoteRevisionId: plan.quoteRevisionId, accessWindow,
      tasks: tasks.map((task, index) => {
        const source = plan.sources.get(task.scopeItemId)!;
        return { position: index + 1, scopeItemId: task.scopeItemId, taskKey: task.key, title: title(task.key),
          scope: measured(source.quantity, source.unit),
          durationMinutes: task.durationMinutes, visit: task.scheduledDate ?? null, owner: owner(task),
          ...(task.assigneeRef && { ownerRef: task.assigneeRef }),
          ...(task.needsReview && { needsReview: true as const }),
          proofNeeded: [...task.proofPoints] };
      }),
      photos: photos as CrewBriefContent["photos"],
      proofNeeded: [...new Set(tasks.flatMap(task => task.proofPoints))],
    };
  }
}
