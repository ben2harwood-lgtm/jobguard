import { v2FeatureMode } from "@jobguard/core";
import { FactReminderError, FactReminderRepository, PracticeAccessError, type FactReminderCommand } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { FactReminderError, factReminderCommandV1, type FactReminderCommand, type FactReminderReceipt,
  type FactReminderView } from "@jobguard/db";

// V2 practice only. The builder's press runs the reminders for one job; reading
// needs the practice job, and running needs the signed-in practice session.
export class FactReminderApplication {
  private readonly access: PracticeAccess;
  private readonly reminders: FactReminderRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.reminders = new FactReminderRepository(pool);
  }

  async read(jobId: string) {
    const { context } = await this.authorize(jobId);
    return this.reminders.read(context, jobId);
  }

  async run(jobId: string, command: FactReminderCommand) {
    const { context } = await this.authorize(jobId);
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    // CW-46 run area: reminders email customers, and chasing stays off in the V2 pilot. Refused before any write.
    if (v2FeatureMode(process.env) === "pilot") throw new FactReminderError("REMINDER_SENDING_OFF");
    return this.reminders.run(context, jobId, this.sessionId, command);
  }

  private authorize(jobId: string) {
    if (v2FeatureMode(process.env) === null) throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.job(jobId);
  }
}
