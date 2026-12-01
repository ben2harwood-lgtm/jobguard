import { PracticeAccessError, WorkPlanError, WorkPlanRepository, workPlanEditV1, workPlanQueryV1,
  type WorkPlan, type WorkPlanEdit } from "@jobguard/db";
import type { Pool } from "pg";
import { z } from "zod";
import { PracticeAccess } from "../practice-access.js";

export { workPlanEditV1, workPlanQueryV1, type WorkPlanEdit };
export type WorkPlanQuery = z.infer<typeof workPlanQueryV1>;
// V2-C9: the explicit command that makes the plan (the GET no longer does).
export const workPlanMakeV1 = z.strictObject({ version: z.literal("work-plan-make-command.v1") });
export type WorkPlanMake = z.infer<typeof workPlanMakeV1>;

export class WorkPlanApplication {
  private readonly access: PracticeAccess;
  private readonly plans: WorkPlanRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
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
  async make(jobId: string, input: WorkPlanMake): Promise<WorkPlan> {
    const { context } = await this.authorize(jobId);
    if (!workPlanMakeV1.safeParse(input).success) throw new WorkPlanError("WORK_PLAN_INVALID_EDIT");
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.plans.open(context, jobId);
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

  private authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.job(jobId);
  }
}
