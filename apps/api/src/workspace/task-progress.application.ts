import { PracticeAccessError, TaskProgressRepository, type TaskProgressCommand } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { TaskProgressError, taskProgressCommandV1, taskProgressKinds, type TaskProgress, type TaskProgressCommand,
  type TaskProgressKind } from "@jobguard/db";

/**
 * V2-F1, V2 only: the builder records a planned task as Done, Blocked or Changed. Observations only: progress
 * never satisfies a proof, completion, invoice or payment gate. E4's afternoon check reads the latest per task.
 */
export class TaskProgressApplication {
  private readonly access: PracticeAccess;
  private readonly progress: TaskProgressRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.progress = new TaskProgressRepository(pool);
  }

  async read(jobId: string) {
    const context = (await this.authorize(jobId)).context;
    return { version: "v2-task-progress-view.v1" as const, jobId, progress: await this.progress.read(context, jobId) };
  }

  async record(jobId: string, command: TaskProgressCommand) {
    const context = (await this.authorize(jobId)).context;
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.progress.record(context, jobId, this.sessionId, command);
  }

  private authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.job(jobId);
  }
}
