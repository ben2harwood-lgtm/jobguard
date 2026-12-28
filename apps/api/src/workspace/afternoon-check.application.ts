import { afternoonCheck, type AfternoonCheck, type AfternoonCheckCalendar, type AfternoonCheckFact, type Truth } from "@jobguard/core";
import { CrewContactRepository, OpenFactRepository, PlanClashRepository, PracticeAccessError, StockRepository, TaskProgressRepository, WorkPlanError, WorkPlanRepository,
  QuoteRoomRepository, type OpenFact, type VerifiedTenantContext, type WorkPlan, type WorkPlanEdit } from "@jobguard/db";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { PracticeAccess } from "../practice-access.js";
import { readHolidays, type ReadinessAdapters } from "../readiness-adapters.js";
import { localV2HolidayAdapters } from "../v2-holiday-calendar.js";

export type { AfternoonCheck };
/** quoteRevisionId names the plan the check read: plan versions restart when the quote changes, so a swap binds both. */
export type AfternoonCheckView = AfternoonCheck & { planMade: boolean; quoteRevisionId: string | null };

const uuid = z.uuid().transform(value => value.toLowerCase());
const taskKey = z.string().min(1).max(100);
/** The builder names the two tasks and the plan (quote revision and version) it saw. The dates come from the check, never the caller. */
export const afternoonCheckSwapV1 = z.strictObject({
  version: z.literal("v2-afternoon-check-swap.v1"), scopeItemId: uuid, taskKey, withScopeItemId: uuid, withTaskKey: taskKey,
  quoteRevisionId: uuid, planVersion: z.number().int().min(0).max(2_147_483_646),
});
export type AfternoonCheckSwapCommand = z.input<typeof afternoonCheckSwapV1>;

/**
 * Whether a work-plan task is recorded as done, by firm and job, keyed "scopeItemId/taskKey". By default the check
 * reads F1's builder-recorded progress (Done is true, Blocked is false). Tests may inject another reader.
 */
export type TaskCompletion = (tenantId: string, jobId: string) => Promise<Readonly<Record<string, Truth>>>;
export const noCompletionRecord: TaskCompletion = async () => ({});

const londonDate = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric",
  month: "2-digit", day: "2-digit" }).format(now);

function factOf(fact: OpenFact): AfternoonCheckFact {
  const detail = fact.detail;
  const label = detail.kind === "customer_choice" ? detail.question : detail.kind === "merchant_delivery_date" ? detail.item : detail.need;
  const answer = fact.answer?.kind === "crew_availability" ? { available: fact.answer.available }
    : fact.answer?.kind === "merchant_delivery_date" ? { deliveryDate: fact.answer.deliveryDate } : fact.answer ? {} : null;
  return { kind: fact.kind, status: fact.status, scopeItemId: fact.scopeItemId, taskKey: fact.planTask?.taskKey ?? null, label, answer };
}

/**
 * V2-E4, V2 only: the afternoon check. Read-only: it reads the current plan, open facts, stock, crew
 * records and (V2-E5) the crew's bookings on the firm's other jobs through the firm-locked repositories and
 * writes nothing. A swap is two ordinary work-plan edits
 * in one transaction, with the plan version the builder saw, so a stale swap is the existing conflict.
 */
export class AfternoonCheckApplication {
  private readonly access: PracticeAccess;
  private readonly plans: WorkPlanRepository;

  constructor(private readonly pool: Pool, private readonly sessionId?: string,
    private readonly adapters: ReadinessAdapters = localV2HolidayAdapters,
    private readonly completion?: TaskCompletion) {
    this.access = new PracticeAccess(pool, sessionId);
    this.plans = new WorkPlanRepository(pool);
  }

  async read(jobId: string, now: Date = new Date()): Promise<AfternoonCheckView> {
    const context = (await this.authorize(jobId)).context;
    return (await this.compute(context, jobId, now)).view;
  }

  async applySwap(jobId: string, input: AfternoonCheckSwapCommand, now: Date = new Date()) {
    const context = (await this.authorize(jobId)).context;
    const { edits } = await this.proposeIn(context, jobId, input, now);
    return this.plans.editTogether(context, jobId, this.sessionId!, edits);
  }

  /**
   * The swap the check still proposes, as two work-plan edits, after the same checks applySwap makes. V2-E6 applies
   * them with the briefs and the customer's question in one transaction.
   */
  async proposeSwap(jobId: string, input: AfternoonCheckSwapCommand, now: Date = new Date()) {
    const context = (await this.authorize(jobId)).context;
    return this.proposeIn(context, jobId, input, now);
  }

  private async proposeIn(context: VerifiedTenantContext, jobId: string, input: AfternoonCheckSwapCommand, now: Date): Promise<{
    plan: WorkPlan; swap: NonNullable<AfternoonCheck["tasks"][number]["swap"]>; edits: WorkPlanEdit[] }> {
    const parsed = afternoonCheckSwapV1.safeParse(input);
    if (!parsed.success) throw new WorkPlanError("WORK_PLAN_INVALID_EDIT");
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    const command = parsed.data;
    const { view, plan } = await this.compute(context, jobId, now);
    if (!plan || plan.quoteRevisionId.toLowerCase() !== command.quoteRevisionId || view.planVersion !== command.planVersion) throw new WorkPlanError("WORK_PLAN_VERSION_CONFLICT");
    const swap = view.tasks.find(row => row.scopeItemId === command.scopeItemId && row.taskKey === command.taskKey)?.swap;
    // The proposal must still be the one shown; anything else means the plan or its inputs moved on.
    if (!swap || swap.withScopeItemId !== command.withScopeItemId || swap.withTaskKey !== command.withTaskKey) {
      throw new WorkPlanError("WORK_PLAN_VERSION_CONFLICT");
    }
    const edit = (scopeItemId: string, key: string, expectedVersion: number, scheduledDate: string): WorkPlanEdit => {
      const variationRevisionId = plan.scopeItems.find(item => item.scopeItemId === scopeItemId)?.variationRevisionId;
      return { version: "work-plan-edit.v1", commandId: randomUUID(), quoteRevisionId: plan.quoteRevisionId, expectedVersion,
        scopeItemId, taskKey: key, ...(variationRevisionId && { variationRevisionId }), changes: { scheduledDate } };
    };
    return { plan, swap, edits: [
      edit(swap.withScopeItemId, swap.withTaskKey, command.planVersion, swap.toDate),
      edit(command.scopeItemId, command.taskKey, command.planVersion + 1, swap.fromDate),
    ] };
  }

  private async compute(context: VerifiedTenantContext, jobId: string, now: Date): Promise<{ view: AfternoonCheckView; plan: WorkPlan | null }> {
    const plan = await this.plans.readCurrent(context, jobId);
    const [crew, facts, stock, completed, holidays, bookedElsewhere, rooms] = await Promise.all([
      new CrewContactRepository(this.pool).list(context),
      new OpenFactRepository(this.pool).read(context, jobId, { version: "v2-open-fact-query.v1" }),
      plan ? new StockRepository(this.pool).read(context, jobId) : null,
      this.completion ? this.completion(context.tenantId, jobId) : new TaskProgressRepository(this.pool).completion(context, jobId),
      readHolidays(this.adapters, "england-and-wales", now.toISOString()),
      // V2-E5: the crew's slots on the firm's other jobs, as "crewRef/date" only.
      // H1 CL-08: another job whose plan can't be read leaves only its own crew records unknown.
      plan ? new PlanClashRepository(this.pool).bookedElsewhere(context, jobId, plan.tasks) : { slots: [], uncheckedCrew: [] },
      // The quote's rooms for the plan's own revision, as labels only. An approved extra is in no room.
      plan ? new QuoteRoomRepository(this.pool).roomsOf(context, plan.quoteRevisionId) : new Map<string, string>(),
    ]);
    const calendar: AfternoonCheckCalendar = holidays.state === "known" ? { state: "known",
      jurisdiction: holidays.value.jurisdiction, holidays: holidays.value.holidays, from: holidays.value.from,
      through: holidays.value.through } : { state: "unknown" };
    // Only this firm's crew records count (row security already hides others'). A ref to anything else is no crew.
    const firmCrew = new Set(crew.map(member => member.crewId));
    const check = afternoonCheck({ version: "afternoon-check-input.v1", tenantId: context.tenantId, jobId,
      today: londonDate(now), evaluatedAt: now.toISOString(), planVersion: plan?.version ?? 0, calendar,
      tasks: (plan?.tasks ?? []).map(task => ({ scopeItemId: task.scopeItemId, taskKey: task.key, title: task.title,
        scheduledDate: task.scheduledDate ?? null,
        dependsOn: task.dependsOn.map(dep => ({ scopeItemId: dep.scopeItemId, taskKey: dep.templateTaskKey })),
        crewRef: task.assigneeRef && firmCrew.has(task.assigneeRef) ? task.assigneeRef : null,
        crewNamed: !task.assigneeRef && Boolean(task.assignee?.trim()), materialNeeds: task.materialNeeds,
        room: rooms.get(task.scopeItemId.toLowerCase()) ?? null })),
      completed, facts: facts.map(factOf), bookedElsewhere: bookedElsewhere.slots, uncheckedCrew: bookedElsewhere.uncheckedCrew,
      materials: (stock?.lines ?? []).map(line => ({ scopeItemId: line.scopeItemId, product: line.product ?? null,
        requiredPacks: line.requiredPacks, availablePacks: line.availablePacks })) });
    return { view: { ...check, planMade: plan !== null, quoteRevisionId: plan?.quoteRevisionId ?? null }, plan };
  }

  private authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.job(jobId);
  }
}
