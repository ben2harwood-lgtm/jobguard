import type { Pool } from "pg";
import { PracticeAccessError, V2JobProfitRepository } from "@jobguard/db";
import { PracticeAccess } from "../practice-access.js";
import { v2FeatureMode } from "@jobguard/core";

export class V2JobProfitApplication {
  constructor(private readonly pool: Pool, private readonly sessionId?: string) {}
  async read(jobId: string) {
    // CW-46: rehearsal and the V2 pilot; the practice session check needs a pilot-marked database.
    if (v2FeatureMode(process.env) === null) {
      throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    }
    const actor = await new PracticeAccess(this.pool, this.sessionId).job(jobId);
    return new V2JobProfitRepository(this.pool).read(actor.context, jobId, actor);
  }
}
