import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

/**
 * FM-M1: pilot usage counters (migration 2350). What a builder's request may say happened. The database adds the firm,
 * tenant and actor from the bound request, and writes nothing off the pilot.
 */
export type PilotEvent = "job_started" | "job_opened" | "help_needed";

/** A one-way reference to the builder's session, salted by purpose: it tells two sessions apart and nothing else. */
export function pilotSessionRef(sessionId: string): string {
  return createHash("sha256").update(`v2-pilot-event:${sessionId}`).digest("hex");
}

type Warn = (message: string, detail: { event: PilotEvent; code: string }) => void;
const defaultWarn: Warn = (message, detail) => console.warn(message, detail);

// "Opened" is asked once per session and job in each process, so reading a job again costs nothing.
const opened = new Set<string>();
const OPENED_LIMIT = 5_000;

/**
 * Records one pilot event in its own transaction, after the builder's action has committed. It never throws: a failed
 * count is logged (event name and error code only, never ids or words) and the builder's action carries on as if
 * nothing happened. Returns true only when a row was added.
 */
export async function recordPilotEvent(pool: Pool, context: VerifiedTenantContext, sessionId: string, event: PilotEvent,
  jobId: string | null, warn: Warn = defaultWarn): Promise<boolean> {
  // Only a pilot server asks: rehearsal, seed and CI never open the transaction. The database still decides (it writes
  // only when it is marked pilot), so a wrong setting can't add a row anywhere else.
  if (process.env.JOBGUARD_ENV !== "pilot_no_charge") return false;
  const key = event === "job_opened" ? `${pilotSessionRef(sessionId)}:${jobId}` : null;
  if (key && opened.has(key)) return false;
  try {
    const added = await withTenant(pool, context, async ({ $client: client }) => {
      // Outside review P2: the count is awaited after the builder's own work, so it may never hold the reply for long.
      // A slow statement or a held lock gives up in two seconds and the count is skipped, as on any other failure.
      await client.query("SET LOCAL statement_timeout = 2000");
      await client.query("SET LOCAL lock_timeout = 2000");
      return (await client.query<{ added: boolean }>("SELECT app.v2_pilot_record_event($1, $2, $3) AS added",
        [event, jobId, pilotSessionRef(sessionId)])).rows[0]?.added === true;
    });
    if (key) {
      if (opened.size >= OPENED_LIMIT) opened.clear();
      opened.add(key);
    }
    return added;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    warn("pilot event not recorded", { event, code: typeof code === "string" ? code : "UNKNOWN" });
    return false;
  }
}
