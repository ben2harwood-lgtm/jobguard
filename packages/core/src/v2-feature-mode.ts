// P4: one gate for the JobGuard Ultimate (V2) workspace features.
// rehearsal = the local synthetic stack (JOBGUARD_LOCAL_V2=1 + synthetic_demo).
// pilot     = the no-charge pilot server (JOBGUARD_LOCAL_V2=1 + pilot_no_charge); the server must
//             also carry the app.v2_is_pilot() marker (checked by @jobguard/db assertV2Deployment).
// A site is open in pilot only when it says so: anything that sends outside the firm, takes or
// schedules money, shares a link, or calls an AI service stays "closed" until audited on its own.
export type V2FeatureMode = "rehearsal" | "pilot";
export type V2PilotSite = "open" | "closed";
type Env = Readonly<Record<string, string | undefined>>;

export function v2FeatureMode(env: Env): V2FeatureMode | null {
  if (env.JOBGUARD_LOCAL_V2 !== "1") return null;
  if (env.JOBGUARD_ENV === "synthetic_demo") return "rehearsal";
  if (env.JOBGUARD_ENV === "pilot_no_charge") return "pilot";
  return null;
}

export function v2FeaturesAllowed(env: Env, pilot: V2PilotSite): boolean {
  const mode = v2FeatureMode(env);
  return mode === "rehearsal" || (mode === "pilot" && pilot === "open");
}
