import { PracticeAccessError, PracticeJobError, PracticeJobRepository } from "@jobguard/db";
import type { Pool } from "pg";
import { z } from "zod";
import { PracticeAccess } from "../practice-access.js";

export { PracticeJobError };

const jobIdV1 = z.uuid();

/** CW-22 guided first job: mark the firm's practice job, and list the firm's practice jobs. V2 only. */
export class PracticeJobApplication {
  private readonly access: PracticeAccess;
  private readonly jobs: PracticeJobRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.jobs = new PracticeJobRepository(pool);
  }

  async mark(jobId: unknown): Promise<{ jobId: string }> {
    const parsed = jobIdV1.safeParse(jobId);
    const { context } = await this.authorize();
    if (!parsed.success) throw new PracticeJobError("PRACTICE_JOB_REFUSED");
    await this.jobs.mark(context, this.sessionId!, parsed.data);
    return { jobId: parsed.data };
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
