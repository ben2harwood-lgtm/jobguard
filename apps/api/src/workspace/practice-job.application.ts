import { PracticeAccessError, PracticeJobError, PracticeJobRepository } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { PracticeJobError };

/** CW-22 guided first job: list the firm's practice jobs. V2 only. The job is marked when its draft is made (capture). */
export class PracticeJobApplication {
  private readonly access: PracticeAccess;
  private readonly jobs: PracticeJobRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.jobs = new PracticeJobRepository(pool);
  }

  async list(): Promise<string[]> {
    const { context } = await this.authorize();
    return this.jobs.list(context);
  }

  private async authorize() {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.access.session();
  }
}
