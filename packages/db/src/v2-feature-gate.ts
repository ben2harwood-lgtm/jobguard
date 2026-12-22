import { v2FeatureMode, type V2PilotSite } from "@jobguard/core";
import { PracticeAccessError } from "./practice-session.js";

// P4: the one gate a V2 repository or service calls before it works.
// Rehearsal: unchanged (env only). Pilot: the site must be marked "open" AND the database must carry
// the immutable app.v2_is_pilot() marker (2273), so pilot env pointed at a rehearsal database, or
// any other database, refuses. The marker is read once per pool; a refused read is not cached.
type MarkerQueryable = { query: (sql: string) => Promise<{ rows: Array<{ pilot?: unknown }> }> };
const markers = new WeakMap<object, Promise<boolean>>();
const identityMarkers = new WeakMap<object, Promise<boolean>>();
// 2362: the identity role has no USAGE on schema app, so its pool reads the marker through identity.v2_is_pilot().
const APP_MARKER = "SELECT app.v2_is_pilot() AS pilot", IDENTITY_MARKER = "SELECT identity.v2_is_pilot() AS pilot";

function pilotMarker(pool: MarkerQueryable, sql = APP_MARKER, cache = markers): Promise<boolean> {
  let marker = cache.get(pool);
  if (!marker) {
    marker = pool.query(sql).then(({ rows }) => rows[0]?.pilot === true);
    marker.catch(() => cache.delete(pool));
    cache.set(pool, marker);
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

/** The same gate for a pool connected as jobguard_identity (sign-in, linked practice entry). */
export async function requireV2IdentityFeatures(identityPool: MarkerQueryable, pilot: V2PilotSite,
  env: Readonly<Record<string, string | undefined>> = process.env): Promise<"rehearsal" | "pilot"> {
  const mode = v2FeatureMode(env);
  if (mode === "rehearsal") return mode;
  if (mode === "pilot" && pilot === "open" && await pilotMarker(identityPool, IDENTITY_MARKER, identityMarkers)) return mode;
  throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
}
