import { HireRepository, HireError, PracticeAccessError, WorkPlanError, hireCommandV1 } from "@jobguard/db";
import type { Pool } from "pg";
import { WorkPlanApplication } from "./work-plan.application.js";
import { PracticeAccess } from "../practice-access.js";
import { v2FeatureMode } from "@jobguard/core";
export type { HireItem, HireTask } from "@jobguard/db";

/** Builder-only V2 operational records. No send, ledger, detector or fee dependency. */
export class HireApplication {
  private readonly access: PracticeAccess;
  private readonly hires: HireRepository;
  constructor(private readonly pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.hires = new HireRepository(pool);
  }
  private async authorize(jobId: string) {
    // CW-46: rehearsal and the V2 pilot; the practice session check needs a pilot-marked database.
    if (v2FeatureMode(process.env) === null) {
      throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    }
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.access.job(jobId);
  }
  // C9: reads the plan only. It never makes one (making a plan is the work plan's own explicit command).
  // Null when the job has no current quote revision or no plan yet: hires can still be recorded, with no
  // tasks to link.
  private async plan(jobId: string) {
    try {
      return await new WorkPlanApplication(this.pool, this.sessionId).view(jobId, { version: "work-plan-query.v1" });
    } catch (error) {
      if (error instanceof WorkPlanError && ["QUOTE_REVISION_NOT_FOUND", "WORK_PLAN_DRAFT_REQUIRED"].includes(error.code)) return null;
      throw error;
    }
  }
  async list(jobId: string) {
    const { context } = await this.authorize(jobId);
    const plan = await this.plan(jobId);
    return { environment: "synthetic_demo", tasks: (plan?.tasks ?? []).map(task => ({ quoteRevisionId: plan!.quoteRevisionId,
      scopeItemId: task.scopeItemId, templateTaskKey: task.key, title: task.title })),
      items: await this.hires.list(context, jobId, this.sessionId!, new Date(), plan ?? undefined) };
  }
  async command(jobId: string, raw: unknown) {
    const { context } = await this.authorize(jobId);
    const parsed = hireCommandV1.safeParse(raw);
    if (!parsed.success) throw new HireError("HIRE_INVALID");
    // A link is checked against the same plan the panel offers, approved extras included.
    // With no plan there is nothing to offer, so any task link is refused as not found.
    const offered = parsed.data.action === "link" ? await this.plan(jobId) ?? { quoteRevisionId: "", tasks: [] } : undefined;
    return this.hires.command(context, jobId, this.sessionId!, parsed.data, offered);
  }
}
