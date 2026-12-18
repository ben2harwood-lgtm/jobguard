import { v2FeatureMode, type V2PilotSite } from "@jobguard/core";
import { PracticeAccessError } from "./practice-session.js";

// P4: the one gate a V2 repository or service calls before it works.
// Rehearsal: unchanged (env only). Pilot: the site must be marked "open" AND the database must carry
// the immutable app.v2_is_pilot() marker (2273), so pilot env pointed at a rehearsal database, or
// any other database, refuses. The marker is read once per pool; a refused read is not cached.
type MarkerQueryable = { query: (sql: string) => Promise<{ rows: Array<{ pilot?: unknown }> }> };
const markers = new WeakMap<object, Promise<boolean>>();

function pilotMarker(pool: MarkerQueryable): Promise<boolean> {
  let marker = markers.get(pool);
  if (!marker) {
    marker = pool.query("SELECT app.v2_is_pilot() AS pilot").then(({ rows }) => rows[0]?.pilot === true);
    marker.catch(() => markers.delete(pool));
    markers.set(pool, marker);
  }
  return marker;
}

export async function requireV2Features(pool: MarkerQueryable, pilot: V2PilotSite,
  env: Readonly<Record<string, string | undefined>> = process.env): Promise<"rehearsal" | "pilot"> {
  const mode = v2FeatureMode(env);
  if (mode === "rehearsal") return mode;
  if (mode === "pilot" && pilot === "open" && await pilotMarker(pool)) return mode;
  throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
}
