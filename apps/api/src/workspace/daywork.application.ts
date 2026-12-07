import { DayworkRepository, PracticeAccessError } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";
export type { DayworkSheetView, DayworkVersion } from "@jobguard/db";

/** V2-F7: builder-only daywork sheets. Each version is the next priced revision of the sheet's own extra; only the
 * customer approves it, by link. Nothing is sent from here. */
export class DayworkApplication {
  private readonly access: PracticeAccess;
  private readonly sheets: DayworkRepository;
  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.sheets = new DayworkRepository(pool);
  }
  private async authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo") {
      throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    }
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    return this.access.job(jobId);
  }
  async list(jobId: string) {
    const { context } = await this.authorize(jobId);
    return { version: "v2-daywork-sheets.v1", environment: "synthetic_demo", jobId, sheets: await this.sheets.list(context, jobId) };
  }
  async command(jobId: string, raw: unknown) {
    const { context, membershipId } = await this.authorize(jobId);
    return this.sheets.command(context, jobId, this.sessionId!, membershipId, raw);
  }
}
