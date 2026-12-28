import { v2FeatureMode } from "@jobguard/core";

/**
 * CW-46: practice sessions are read in rehearsal (synthetic_demo) and in the V2 pilot (pilot_no_charge). Who gets in
 * is decided after this, by authenticatePracticeSession: in pilot only a linked session on a pilot-marked database.
 * Kept in its own module so route tests that mock synthetic-server still see the real mode check.
 */
export function practiceModeOpen(env: Readonly<Record<string, string | undefined>> = process.env) {
  return env.JOBGUARD_ENV === "synthetic_demo" || v2FeatureMode(env) === "pilot";
}

/** PILOT-WORDS: true in the V2 pilot. Shared web helpers ask here, not @jobguard/core, because route tests that load
 * them in a sandbox allow this module (the real one) and no other package import. */
export function pilotFirmMode(env: Readonly<Record<string, string | undefined>> = process.env) {
  return v2FeatureMode(env) === "pilot";
}
