import type { Pool } from "pg";
import { v2FeatureMode } from "@jobguard/core";
import { PaymentScheduleRepository, PracticeAccessError } from "@jobguard/db";
import { PracticeAccess } from "../practice-access.js";

export class PaymentScheduleApplication {
  private readonly access: PracticeAccess;
  private readonly schedules: PaymentScheduleRepository;
  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.schedules = new PaymentScheduleRepository(pool);
  }
  private async authorize(jobId: string) {
    // PILOT-SCHEDULE-CARD: rehearsal or the pilot. In the pilot the practice session's own gate (requireV2Features)
    // admits only a pilot-marked database and a linked session, before anything else is read.
    if (v2FeatureMode(process.env) === null) throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.job(jobId);
  }
  async read(jobId: string) {
    const { context } = await this.authorize(jobId);
    return this.schedules.read(context, jobId);
  }
  async set(jobId: string, raw: unknown) {
    const { context } = await this.authorize(jobId);
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    const version = raw && typeof raw === "object" && "version" in raw ? raw.version : undefined;
    if (version === "payment-schedule-task-done.v1") return this.schedules.recordTaskDone(context, jobId, this.sessionId, raw);
    // V2-K5B-1: drafts only; nothing here issues, numbers or sends an invoice.
    if (version === "v2-stage-draft-command.v1") return this.schedules.draftStage(context, jobId, this.sessionId, raw);
    if (version === "v2-stage-draft-withdraw-command.v1") return this.schedules.withdrawDraft(context, jobId, this.sessionId, raw);
    return this.schedules.set(context, jobId, this.sessionId, raw);
  }
}
