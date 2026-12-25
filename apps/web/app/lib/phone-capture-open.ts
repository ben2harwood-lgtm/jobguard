/**
 * Phone capture (site photos, and diary notes and extras kept on the phone until they send) is shown only where the
 * server takes it. The site-photo route and saveV2SitePhoto accept a photo only with V2 on in synthetic_demo, and the
 * diary route takes notes only in synthetic_demo. The V2 pilot (pilot_no_charge) refuses both, so its pages keep the
 * forms that send straight away. Outside review (Neon, 35ed304b): a pilot builder could otherwise queue captures that
 * every send refuses.
 */
export function phoneCaptureOpen(env: Readonly<Record<string, string | undefined>>) {
  return env.JOBGUARD_LOCAL_V2 === "1" && env.JOBGUARD_ENV === "synthetic_demo";
}
