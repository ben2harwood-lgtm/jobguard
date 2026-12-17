// P4: the V2 workspace routes a REAL identity session may reach on the no-charge pilot server.
// Pilot never admits practice cookies (jg_session needs synthetic_demo; 2276 turns off linked practice).
// A route joins this list only in the same PR that makes its controller resolve the principal from the
// real session (resolveVerifiedTenantContext, never practiceCookie) and its service call
// requireV2Features(pool, "open"). Sends, payments, share links, calendar feeds, inbound mail and AI
// calls never join it without their own audit.
export type V2PilotRoute = { readonly method: "GET" | "POST"; readonly path: RegExp };
export const V2_PILOT_ROUTES: readonly V2PilotRoute[] = [];

/** The environment argument comes from server configuration, never request data. */
export function v2PilotMode(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.JOBGUARD_LOCAL_V2 === "1" && env.JOBGUARD_ENV === "pilot_no_charge";
}

export function v2PilotRouteAllowed(method: string | undefined, path: string,
  routes: readonly V2PilotRoute[] = V2_PILOT_ROUTES): boolean {
  return routes.some(route => route.method === method && route.path.test(path));
}
