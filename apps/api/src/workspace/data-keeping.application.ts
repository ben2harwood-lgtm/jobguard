import { DataKeepingRepository, PracticeAccessError, type DataKeepingCommand } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { DataKeepingError, dataKeepingCommandV1, type DataKeepingCommand, type DataKeepingReceipt, type DataKeepingStatus,
  type JobDataExport } from "@jobguard/db";

// V2-DF-12: builder-only. How long the job is kept, the deed choice, the job's export, and erasing the saved
// spoken words once the keep period is over. Nothing is sent from here.
export class DataKeepingApplication {
  private readonly access: PracticeAccess;
  private readonly keeping: DataKeepingRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.keeping = new DataKeepingRepository(pool);
  }

  async status(jobId: string) {
    const { context } = await this.authorize(jobId);
    return this.keeping.status(context, jobId);
  }

  async command(jobId: string, command: DataKeepingCommand) {
    const { context } = await this.authorize(jobId);
    return this.keeping.command(context, jobId, this.sessionId!, command);
  }

  async exportJob(jobId: string) {
    const { context } = await this.authorize(jobId);
    return this.keeping.exportJob(context, jobId, this.sessionId!);
  }

  private authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo") {
      throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    }
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.access.job(jobId);
  }
}
