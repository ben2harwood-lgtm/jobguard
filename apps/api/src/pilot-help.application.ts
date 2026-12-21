import type { Pool } from "pg";
import { recordPilotEvent } from "@jobguard/db";
import { PracticeAccess } from "./practice-access.js";

const HOUR_MS = 3_600_000;

/**
 * FM-M1b: the builder's "I need help" tap. In the pilot it counts one help_needed through the FM-M1 door, and nothing
 * else: no text, no message sent. The session reference is salted with the job and the hour, so the door's
 * one-per-session rule becomes at most one per builder session, per job, per clock hour.
 */
export class PilotHelpApplication {
  private readonly access: PracticeAccess;
  constructor(private readonly pool: Pool, private readonly sessionId?: string, private readonly now: () => number = Date.now) {
    this.access = new PracticeAccess(pool, sessionId);
  }

  async record(jobId: string | null): Promise<{ pilot: boolean }> {
    const practice = jobId ? await this.access.job(jobId) : await this.access.session();
    const pilot = process.env.JOBGUARD_ENV === "pilot_no_charge";
    if (pilot && this.sessionId) {
      const hour = Math.floor(this.now() / HOUR_MS);
      await recordPilotEvent(this.pool, practice.context, pilotHelpKey(this.sessionId, jobId, hour), "help_needed", jobId);
    }
    return { pilot };
  }
}

/** The value FM-M1 hashes into the session reference for a help tap (never stored as is). */
export function pilotHelpKey(sessionId: string, jobId: string | null, hour: number): string {
  return `${sessionId}:help:${jobId ?? "none"}:${hour}`;
}
