import { v2FeatureMode } from "@jobguard/core";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * PH-1: the address the Nest API listens on.
 * - Outside V2 (no JOBGUARD_LOCAL_V2): undefined, Nest's default (every interface), as before.
 * - V2 rehearsal (the local stack): always 127.0.0.1. JOBGUARD_API_HOST is refused there.
 * - V2 pilot: 127.0.0.1 unless JOBGUARD_API_HOST is "0.0.0.0". The pilot compose sets it, so the front proxy
 *   reaches api:3401 over the compose network; compose publishes no API port, so the host still has nothing open.
 * Any other value fails the start rather than listening somewhere unexpected.
 */
export function apiListenHost(env: Env): string | undefined {
  if (env.JOBGUARD_LOCAL_V2 !== "1") return undefined;
  const host = env.JOBGUARD_API_HOST;
  if (host === undefined || host === "" || host === "127.0.0.1") return "127.0.0.1";
  if (host === "0.0.0.0" && v2FeatureMode(env) === "pilot") return "0.0.0.0";
  throw new Error("API_LISTEN_HOST_REFUSED");
}
