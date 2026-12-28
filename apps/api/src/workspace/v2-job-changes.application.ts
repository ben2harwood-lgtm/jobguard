import { createHash } from "node:crypto";
import { PracticeAccessError, readJobChanges } from "@jobguard/db";
import type { Pool } from "pg";
import { z } from "zod";
import { PracticeAccess } from "../practice-access.js";

export class V2JobChangesApplication {
  constructor(private readonly pool: Pool, private readonly sessionId?: string) {}

  async read(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo") {
      throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    }
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    if (!z.uuid().safeParse(jobId).success) throw new PracticeAccessError("NOT_FOUND");
    // Authenticate first. Check job ownership inside the same snapshot as all money reads.
    const { context, digest } = await new PracticeAccess(this.pool, this.sessionId).session();
    return readJobChanges(this.pool, context, jobId.toLowerCase(), digest, createHash("sha256").update(this.sessionId).digest("hex"));
  }
}
