import { FinalCheckError } from "@jobguard/core";
import { requireV2Features } from "@jobguard/db";

/** A pool that can read the database's pilot marker (app.v2_is_pilot()). */
export type FinalCheckMarkerPool = Parameters<typeof requireV2Features>[0];

/**
 * The Final Check's one environment gate, for the queue executor, the worker and the practice run. Rehearsal: the
 * environment alone. The V2 pilot (Codex outside review BA10 P2): the environment flags AND the database's immutable
 * pilot marker, read through requireV2Features, so pilot flags pointed at any other database refuse before any read.
 * No marker pool, a refused marker read or a "not pilot" answer all refuse. Everything else refuses.
 */
export async function requireFinalCheckEnvironment(environment: string, markerPool?: FinalCheckMarkerPool): Promise<void> {
  if (environment === "synthetic_demo") return;
  if (environment === "pilot_no_charge" && process.env.JOBGUARD_LOCAL_V2 === "1" && markerPool
    && await requireV2Features(markerPool, "open").then(mode => mode === "pilot", () => false)) return;
  throw new FinalCheckError("FINAL_CHECK_FORBIDDEN");
}
