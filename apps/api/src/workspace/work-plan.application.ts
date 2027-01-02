import { SUGGEST_DAYS_HORIZON_YEARS, suggestDays } from "@jobguard/core";
import { PracticeAccessError, WorkPlanError, WorkPlanRepository, workPlanEditV1, workPlanQueryV1,
  type WorkPlan, type WorkPlanEdit } from "@jobguard/db";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { PracticeAccess } from "../practice-access.js";
import { readHolidays, type ReadinessAdapters } from "../readiness-adapters.js";
import { localV2HolidayAdapters } from "../v2-holiday-calendar.js";

export { workPlanEditV1, workPlanQueryV1, type WorkPlanEdit };
export type WorkPlanQuery = z.infer<typeof workPlanQueryV1>;
// V2-C9: the explicit command that makes the plan (the GET no longer does).
export const workPlanMakeV1 = z.strictObject({ version: z.literal("work-plan-make-command.v1") });
export type WorkPlanMake = z.infer<typeof workPlanMakeV1>;
/**
 * CW-23: "Suggest days". The builder names the plan they saw (quote revision and version) and the first day work can
 * start. The days come from the plan's own order and times, never the caller.
 */
export const workPlanSuggestDaysV1 = z.strictObject({
  version: z.literal("work-plan-suggest-days.v1"),
  quoteRevisionId: z.uuid().transform(value => value.toLowerCase()),
  expectedVersion: z.number().int().min(0).max(2_147_483_646),
  startDate: z.iso.date(),
});
export type WorkPlanSuggestDays = z.input<typeof workPlanSuggestDaysV1>;

const londonDate = (now: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric",
  month: "2-digit", day: "2-digit" }).format(now);

function dayEdits(plan: WorkPlan, startDate: string, holidays: readonly string[]): WorkPlanEdit[] {
  const id = (scopeItemId: string, key: string) => `${scopeItemId}/${key}`;
  const days = suggestDays({ startDate, holidays,
    tasks: plan.tasks.map(task => ({ id: id(task.scopeItemId, task.key), position: task.position,
      durationMinutes: task.durationMinutes, scheduledDate: task.scheduledDate ?? null })) });
  const byId = new Map(plan.tasks.map(task => [id(task.scopeItemId, task.key), task]));
  const variations = new Map(plan.scopeItems.flatMap(item => item.variationRevisionId ? [[item.scopeItemId, item.variationRevisionId]] : []));
  return days.map((day, index) => {
    const task = byId.get(day.id)!;
    const variationRevisionId = variations.get(task.scopeItemId);
    return { version: "work-plan-edit.v1", commandId: randomUUID(), quoteRevisionId: plan.quoteRevisionId,
      expectedVersion: plan.version + index, scopeItemId: task.scopeItemId, taskKey: task.key,
      ...(variationRevisionId && { variationRevisionId }), changes: { scheduledDate: day.date } };
  });
}

export class WorkPlanApplication {
  private readonly access: PracticeAccess;
  private readonly plans: WorkPlanRepository;

  constructor(pool: Pool, private readonly sessionId?: string,
    private readonly adapters: ReadinessAdapters = localV2HolidayAdapters) {
    this.access = new PracticeAccess(pool, sessionId);
    this.plans = new WorkPlanRepository(pool);
  }

  async read(jobId: string, query: WorkPlanQuery): Promise<WorkPlan> {
    const { context } = await this.authorize(jobId);
    if (!workPlanQueryV1.safeParse(query).success) throw new WorkPlanError("WORK_PLAN_INVALID_QUERY");
    return this.plans.open(context, jobId);
  }

  // V2-C9: the read-only view for GET. Null until the plan is made; making it is an explicit command (make).
  async view(jobId: string, query: WorkPlanQuery): Promise<WorkPlan | null> {
    const { context } = await this.authorize(jobId);
    if (!workPlanQueryV1.safeParse(query).success) throw new WorkPlanError("WORK_PLAN_INVALID_QUERY");
    return this.plans.readCurrent(context, jobId);
  }

  // V2-C9: makes the current revision's plan. Idempotent and safe under concurrency: generation takes the
  // draft lock and inserts at most once, so two presses give one plan and the same answer.
  async make(jobId: string, input: WorkPlanMake, now: Date = new Date()): Promise<WorkPlan> {
    const { context } = await this.authorize(jobId);
    if (!workPlanMakeV1.safeParse(input).success) throw new WorkPlanError("WORK_PLAN_INVALID_EDIT");
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    // Same starting point as the manual picker: tomorrow in London, then skip non-working days.
    const tomorrow = new Date(`${londonDate(now)}T12:00:00Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const calendar = await readHolidays(this.adapters, "england-and-wales", now.toISOString());
    const holidays = calendar.state === "known" ? calendar.value.holidays : [];
    return this.plans.open(context, jobId, { sessionId: this.sessionId,
      edits: plan => dayEdits(plan, tomorrow.toISOString().slice(0, 10), holidays) });
  }

  async exportInternal(jobId: string, query: WorkPlanQuery) {
    return JSON.stringify({ version: "work-plan-export.v1", environment: "synthetic_demo",
      notice: "Practice sandbox — synthetic data; nothing is sent or charged", plan: await this.read(jobId, query) });
  }

  async edit(jobId: string, input: WorkPlanEdit) {
    const { context } = await this.authorize(jobId);
    const parsed = workPlanEditV1.safeParse(input);
    if (!parsed.success) throw new WorkPlanError("WORK_PLAN_INVALID_EDIT");
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.plans.edit(context, jobId, this.sessionId, parsed.data);
  }

  /**
   * CW-23: fills each task that has no day, in plan order, from its time and the working week (Monday to Friday,
   * England and Wales bank holidays skipped where the calendar covers the days; the answer says when it did not). Days already set stay. The days are
   * ordinary work-plan edits saved together in one transaction, so a plan that changed since it was shown is the
   * usual version conflict and nothing is saved. Nothing is sent to anyone.
   */
  async suggestDays(jobId: string, input: WorkPlanSuggestDays, now: Date = new Date()) {
    const { context } = await this.authorize(jobId);
    const parsed = workPlanSuggestDaysV1.safeParse(input);
    if (!parsed.success) throw new WorkPlanError("WORK_PLAN_INVALID_EDIT");
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    const command = parsed.data;
    const today = londonDate(now);
    const latest = new Date(`${today}T12:00:00Z`);
    latest.setUTCFullYear(latest.getUTCFullYear() + SUGGEST_DAYS_HORIZON_YEARS);
    if (command.startDate < today || command.startDate > latest.toISOString().slice(0, 10)) throw new WorkPlanError("WORK_PLAN_INVALID_EDIT");
    const plan = await this.plans.readCurrent(context, jobId);
    if (!plan || plan.quoteRevisionId.toLowerCase() !== command.quoteRevisionId || plan.version !== command.expectedVersion) {
      throw new WorkPlanError("WORK_PLAN_VERSION_CONFLICT");
    }
    const calendar = await readHolidays(this.adapters, "england-and-wales", now.toISOString());
    const edits = dayEdits(plan, command.startDate, calendar.state === "known" ? calendar.value.holidays : []);
    if (edits.length) await this.plans.editTogether(context, jobId, this.sessionId, edits);
    // Codex P2 on #1622: the calendar covers a fixed range (and may be stale or unavailable). Bank holidays count as
    // checked only when every suggested day falls inside it; otherwise the answer says up to when they were checked.
    const covered = calendar.state === "known" ? calendar.value : null;
    const bankHolidaysChecked = covered !== null && edits.every(edit => edit.changes.scheduledDate! >= covered.from && edit.changes.scheduledDate! <= covered.through);
    return { suggested: edits.length, bankHolidaysChecked, bankHolidaysCheckedThrough: covered?.through ?? null };
  }

  private authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.job(jobId);
  }
}
