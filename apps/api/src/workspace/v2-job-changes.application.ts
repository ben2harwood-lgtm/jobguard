import { createHash } from "node:crypto";
import { PracticeAccessError, readJobChanges } from "@jobguard/db";
import type { Pool } from "pg";
import { z } from "zod";
import { PracticeAccess } from "../practice-access.js";
import { v2FeatureMode } from "@jobguard/core";

export class V2JobChangesApplication {
  constructor(private readonly pool: Pool, private readonly sessionId?: string) {}

  async read(jobId: string) {
    // CW-46: rehearsal and the V2 pilot; the practice session check needs a pilot-marked database.
    if (v2FeatureMode(process.env) === null) {
      throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    }
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    if (!z.uuid().safeParse(jobId).success) throw new PracticeAccessError("NOT_FOUND");
    // Authenticate first. Check job ownership inside the same snapshot as all money reads.
    const { context, digest } = await new PracticeAccess(this.pool, this.sessionId).session();
    return readJobChanges(this.pool, context, jobId.toLowerCase(), digest, createHash("sha256").update(this.sessionId).digest("hex"));
  }
}
