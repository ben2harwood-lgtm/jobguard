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
const trade = z.string().trim().min(1).max(100).refine(text => !text.includes("\0"));

// Crew-facing text never carries money. A price, rate or currency word in scope wording is left out of the brief
// (the accepted wording is frozen, so the brief can't wait for it to change); a measurement such as 2.40 m stays.
// Digits, with commas only as thousands groups ("1,250"), so "6, £40" is a quantity then a price.
const AMOUNT = String.raw`(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?`, RANGE = String.raw`\s*(?:-|–|—|to)\s*`;
// A written amount ("twenty", "two hundred and fifty").
const NUMBER = String.raw`(?:a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)`;
const WRITTEN = String.raw`${NUMBER}(?:(?:\s+and\s+|[\s-]+)${NUMBER})*`;
const SYMBOL = String.raw`[£$€]`, CODE = String.raw`(?:gbp|eur|usd)`;
// A street named for a currency word ("20 Pound Lane", "20 Dollar Road") is an address, not a price.
const STREET = String.raw`(?!\s+(?:lane|road|rd|street|st|close|way|hill|avenue|ave|place|court|green|drive|row|yard|walk|terrace|mews)\b)`;
// After an amount: a currency word or code, or a lower-case "p" (not "p.m.", and not a pole count such as "3P").
const WORD = String.raw`(?:(?:pounds?|quid|pence|euros?|dollars?|grand|${CODE})\b${STREET}|(?-i:p)\b(?!\.\s*m\b))`;
// A rate's unit after a price ("/m²", "per day").
const TAIL = String.raw`(?:\s*(?:\/|per\b)\s*[^\s,;.]+)?`;
// A bare amount per unit of labour time is a rate even without a currency ("250/day", "250 a day"); a measurement isn't.
const LABOUR = String.raw`(?:half[- ]?day|day|hr|hour|week|wk|visit|shift)s?`;
// Units and times a number can carry that make it a measurement or a time, not money.
const MEASURE = String.raw`(?:mm|cm|m|km|m²|m2|m³|m3|metres?|meters?|in|inch(?:es)?|ft|feet|kg|g|t|tonnes?|l|litres?|liters?|°|%|am|pm|a\.m\.|p\.m\.|hrs?|mins?|centres?|centers?|o'?clock)\b|°|%`;
// VAT after an amount, with or without its rate ("250 + VAT", "250 + 20% VAT").
const VAT = String.raw`\s*(?:\+|plus\b|inc\b\.?|incl\b\.?|including\b|inclusive\s+of\b|ex\b\.?|excl?\b\.?|excluding\b|exclusive\s+of\b|no\b)?\s*(?:\d+(?:\.\d+)?\s*%\s*)?vat\b`;
// A price marked by its currency, a per-unit-of-time rate or VAT, once the amount is read.
const MARK = String.raw`(?:\s*${WORD}|\s*${SYMBOL}(?!\s*\d)|\s*(?:\/|per\b|an?\b)\s*${LABOUR}\b|${VAT})`;
const MONEY = new RegExp(
  // Both ends of a range when either end carries a currency: "between £40 and 50", "between 40 and £50",
  // "40 to £50", "between 40 and 50 pounds".
  String.raw`(?:\bbetween\s+(?:${SYMBOL}|\b${CODE})\s*${AMOUNT}\s+and\s+(?:${SYMBOL}|\b${CODE})?\s*${AMOUNT}(?:${MARK})?${TAIL}` +
  String.raw`|\b(?:between\s+)?${AMOUNT}(?:\s+and\s+|${RANGE})(?:${SYMBOL}|\b${CODE})\s*${AMOUNT}(?:${MARK})?${TAIL}` +
  // A unit price written with "@" or "at … each" ("12 tiles @ 4.50 each"): the price goes, the quantity stays.
  // "at 8 each morning" is a time.
  // A measurement or a clock time after "@" ("@ 400 mm centres", "@ 08:30") isn't a price.
  String.raw`|(?<=@\s*)${AMOUNT}(?:${RANGE}${AMOUNT})?(?!\d|[.,:]\d|\s*(?:${MEASURE}))(?:\s*(?:each|ea)\b)?${TAIL}` +
  String.raw`|(?<=\bat\s+)${AMOUNT}(?:${RANGE}${AMOUNT})?\s*(?:each|ea)\b(?!\s+(?:morning|afternoon|evening|night|day|week|time|visit|shift)s?\b)` +
  // An amount in pounds and pence then "each" ("passes, 4.50 each", "4.50–5.00 each").
  String.raw`|\b\d+\.\d{2}(?:${RANGE}\d+\.\d{2})?\s*(?:each|ea)\b` +
  String.raw`|\bbetween\s+${AMOUNT}\s+and\s+${AMOUNT}${MARK}${TAIL}` +
  // An amount qualified by VAT ("250 + VAT") is a price even without a currency.
  String.raw`|\b${AMOUNT}(?:${RANGE}${AMOUNT})?${VAT}` +
  String.raw`|(?:${SYMBOL}|\b${CODE})\s*${AMOUNT}(?:${RANGE}(?:${SYMBOL}|\b${CODE})?\s*${AMOUNT})?(?:\s*(?:k\b|(?-i:p)\b(?!\.\s*m\b)))?${TAIL}` +
  String.raw`|\b(?:${AMOUNT}(?:${RANGE}${AMOUNT})?|${WRITTEN})\s*${WORD}${TAIL}` +
  // An amount then its currency mark ("40€/m²"); a mark followed by digits belongs to the next price instead.
  String.raw`|\b${AMOUNT}(?:${RANGE}${AMOUNT})?\s*${SYMBOL}(?!\s*\d)${TAIL}` +
  String.raw`|\b${AMOUNT}(?:${RANGE}${AMOUNT})?\s*(?:\/|per\b|an?\b)\s*${LABOUR}\b` +
  // A currency mark or code on its own. A word such as "pound" needs an amount, so "Pound Lane" stays.
  String.raw`|${SYMBOL}|\b(?:${CODE}|quid)\b)`, "giu");
export const PRICE_LEFT_OUT = "(price left out)";
export const hasPricedWording = (text: string) => new RegExp(MONEY.source, MONEY.flags).test(text);
export const withoutPrices = (text: string) => text.replace(MONEY, PRICE_LEFT_OUT);
const unpriced = (text: string | null | undefined) => text == null ? null : withoutPrices(text);
// A quantity and unit that together read as money ("500 pounds", or a unit that is itself a currency such as "GBP"
// or "£", a cash allowance) are both left out; a physical quantity such as "500 mm" or "m² @ £5" keeps its quantity.
const unpricedQuantity = (quantity: string | null, unit: string | null) =>
  quantity != null && unit != null && (withoutPrices(unit).trimStart().startsWith(PRICE_LEFT_OUT)
    || hasPricedWording(`${quantity} ${withoutPrices(unit)}`))
    ? { quantity: PRICE_LEFT_OUT, unit: PRICE_LEFT_OUT }
    : { quantity, unit: unpriced(unit) };
// Only the brief's own refusals mean the plan no longer produces it; any other failure is raised, not shown as stale.
const staleOnly = (error: unknown) => { if (error instanceof CrewBriefError) return null; throw error; };
export const crewBriefQueryV1 = z.strictObject({
  version: z.literal("v2-crew-brief-query.v1"),
  trade: trade.optional(),
});
export const crewBriefCommandV1 = z.strictObject({
  version: z.literal("v2-crew-brief-command.v1"),
  commandId: uuid,
  trade,
  expectedVersion: z.number().int().min(0).max(2_147_483_646),
  // The builder types the access window for the crew, so a price in it is refused rather than rewritten.
  accessWindow: z.string().trim().min(1).max(200).refine(text => !text.includes("\0") && !hasPricedWording(text)),
  photoIds: z.array(uuid).max(20).refine(ids => new Set(ids).size === ids.length),
});

export type CrewBriefQuery = z.infer<typeof crewBriefQueryV1>;
export type CrewBriefCommand = z.infer<typeof crewBriefCommandV1>;

// Everything a trade receives. Built only from plan tasks, scope wording and the
// builder's chosen access window and photos: no price, value or finding source.
export type CrewBriefContent = {
  version: "v2-crew-brief.v1";
  trade: string;
  quoteRevisionId: string;
  accessWindow: string;
  tasks: {
    position: number;
    scopeItemId: string;
    // The plan task's key, so progress against this brief can name the exact task.
    taskKey: string;
    title: string;
    scope: { description: string; quantity: string | null; unit: string | null };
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
  content: CrewBriefContent;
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

const publicBrief = ({ accessWindow: _a, photoIds: _p, expectedVersion: _e, ...brief }: BriefRow): CrewBrief => brief;

export class CrewBriefRepository {
  constructor(private readonly pool: Pool, private readonly template: WorkPlanTemplate = splashbackDecoratingTemplate) {}

  // Latest brief per trade, marked current when the plan would still produce the same brief.
  read(context: VerifiedTenantContext, jobId: string, query: CrewBriefQuery) {
    return withTenant(this.pool, context, async ({ $client }) => {
      await this.requireJob($client, context.tenantId, jobId);
      const { rows } = await $client.query<BriefRow>(`
        SELECT DISTINCT ON (trade) ${briefColumns} FROM app.v2_crew_brief b
        WHERE (tenant_id, job_id) = ($1, $2) AND ($3::text IS NULL OR trade = $3)
        ORDER BY trade, expected_version DESC
      `, [context.tenantId, jobId, query.trade ?? null]);
      const tasks = rows.length ? await this.planTasks($client, context.tenantId, jobId).catch(staleOnly) : null;
      return Promise.all(rows.map(async row => {
        const rebuilt = tasks && await this.compose($client, tasks, row.trade, row.accessWindow, row.photoIds)
          .catch(staleOnly);
        return { ...publicBrief(row), current: rebuilt !== null && canonical(rebuilt) === canonical(row.content) };
      }));
    });
  }

  async generate(context: VerifiedTenantContext, jobId: string, sessionId: string, input: CrewBriefCommand) {
    const parsed = crewBriefCommandV1.safeParse(input);
    if (!parsed.success) throw new CrewBriefError("CREW_BRIEF_INVALID_COMMAND");
    const command = parsed.data;
    return withTenant(this.pool, context, async database => {
      const { $client } = database;
      const digest = createHash("sha256").update(sessionId).digest("hex");
      const { rows: [actor] } = await $client.query<{ id: string | null }>(
        "SELECT app.v2_work_plan_editor($1) AS id", [digest],
      );
      if (!actor?.id) throw new CrewBriefError("CREW_BRIEF_EDITOR_REQUIRED");
      // Serialise with plan edits and quote saves on the same job.
      await this.requireJob($client, context.tenantId, jobId, true);

      const { rows: [prior] } = await $client.query<Receipt>(`
        SELECT trade, expected_version AS "expectedVersion", access_window AS "accessWindow",
          photo_ids::text[] AS "photoIds", actor_membership_id AS "actorMembershipId", brief_version AS "briefVersion"
        FROM app.v2_crew_brief_command WHERE (tenant_id, job_id, command_id) = ($1, $2, $3)
      `, [context.tenantId, jobId, command.commandId]);
      if (prior) {
        if (prior.actorMembershipId !== actor.id || prior.trade !== command.trade ||
          prior.expectedVersion !== command.expectedVersion || prior.accessWindow !== command.accessWindow ||
          JSON.stringify(prior.photoIds) !== JSON.stringify(command.photoIds)) {
          throw new CrewBriefError("CREW_BRIEF_COMMAND_CONFLICT");
        }
        return publicBrief((await this.revision($client, context.tenantId, jobId, prior.trade, prior.briefVersion))!);
      }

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
      await $client.query(`
        INSERT INTO app.v2_crew_brief_command (tenant_id, job_id, command_id, trade, expected_version, access_window,
          photo_ids, brief_version, actor_membership_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      `, [context.tenantId, jobId, command.commandId, command.trade, command.expectedVersion, command.accessWindow,
        command.photoIds, briefVersion, actor.id]);
      // A replay returned above, so each recorded command appends exactly one event in this transaction.
      await this.audit(database, actor.id, jobId, command, content, briefVersion, unchanged ? "unchanged" : "created");
      return publicBrief((await this.revision($client, context.tenantId, jobId, command.trade, briefVersion))!);
    });
  }

  private audit(database: TenantTransaction, actor: string, jobId: string, command: CrewBriefCommand,
    content: CrewBriefContent, briefVersion: number, outcome: "created" | "unchanged") {
    const sha = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : canonical(value)).digest("hex");
    // Identifiers and counts only; the free-text trade, access window and brief content are hashed.
    return appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${actor}`,
      eventType: "v2_crew_brief.generated", subjectType: "job", subjectRef: jobId,
      payload: {
        references: { commandId: command.commandId, quoteRevisionId: content.quoteRevisionId,
          expectedVersion: String(command.expectedVersion), briefVersion: String(briefVersion + 1), outcome,
          taskCount: String(content.tasks.length), photoCount: String(command.photoIds.length) },
        hashes: { trade: sha(command.trade), accessWindow: sha(command.accessWindow), content: sha(content) },
        classifications: { action: "operational" },
      } }]);
  }

  private async requireJob(client: PoolClient, tenantId: string, jobId: string, lock = false) {
    if (lock) await client.query("SELECT 1 FROM app.quote_draft WHERE (tenant_id, job_id) = ($1, $2) FOR UPDATE", [tenantId, jobId]);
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
  private async planTasks(client: PoolClient, tenantId: string, jobId: string) {
    const { rows: [head] } = await client.query<{ quoteRevisionId: string | null; templateKey: string | null; active: boolean }>(`
      SELECT q.quote_revision_id AS "quoteRevisionId", p.template_key AS "templateKey",
        (a.id IS NOT NULL OR j.accepted_quote_version_id IS NOT NULL) AS active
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
    // A cancelled acceptance still anchors the plan, but a crew is only briefed while the job has an active
    // acceptance or has started: after cancellation the kept brief reads as out of date and can't be exported.
    if (!head?.quoteRevisionId || !head.templateKey || !head.active) throw new CrewBriefError("CREW_BRIEF_ACCEPTED_PLAN_REQUIRED");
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
    return { tenantId, jobId, quoteRevisionId: head.quoteRevisionId, tasks, sources };
  }

  private async compose(client: PoolClient, plan: Awaited<ReturnType<CrewBriefRepository["planTasks"]>>,
    trade: string, accessWindow: string, photoIds: string[]): Promise<CrewBriefContent> {
    // The access window is the builder's own words, stored as typed. One saved before the current price rule (for
    // example "Key deposit GBP20") no longer rebuilds, so its brief reads stale and can't be exported.
    if (hasPricedWording(accessWindow)) throw new CrewBriefError("CREW_BRIEF_OUT_OF_DATE");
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
    // A task assigned to a crew record (C3C assigneeRef) shows that record's latest name, so a
    // reassignment or a name correction changes the brief and marks the old one out of date.
    const refs = [...new Set(tasks.flatMap(task => task.assigneeRef ? [task.assigneeRef] : []))];
    const { rows: crew } = refs.length ? await client.query<{ crewId: string; displayName: string }>(`
      SELECT DISTINCT ON (crew_id) crew_id AS "crewId", display_name AS "displayName"
      FROM app.v2_crew_contact WHERE tenant_id = $1 AND crew_id = ANY($2::uuid[])
      ORDER BY crew_id, revision DESC
    `, [plan.tenantId, refs]) : { rows: [] };
    const crewName = new Map(crew.map(row => [row.crewId, row.displayName]));
    const owner = (task: (typeof tasks)[number]) =>
      unpriced(task.assigneeRef ? crewName.get(task.assigneeRef) : task.assignee);
    return {
      version: "v2-crew-brief.v1", trade: withoutPrices(trade), quoteRevisionId: plan.quoteRevisionId, accessWindow,
      tasks: tasks.map((task, index) => {
        const source = plan.sources.get(task.scopeItemId)!;
        return { position: index + 1, scopeItemId: task.scopeItemId, taskKey: task.key, title: withoutPrices(task.title),
          scope: { description: withoutPrices(source.description), ...unpricedQuantity(source.quantity, source.unit) },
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
