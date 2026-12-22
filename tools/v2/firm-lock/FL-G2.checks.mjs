// G2 seed journeys leave frozen versions on firm A's jobs.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = { "handover versions": [["app.v2_handover_version", "job_id"]] };

export function register(helpers) {
  const unproven = registerFirmChecks(helpers, "FL-G2", families);
  helpers.test("FL-G2: firm A had a saved version to prove", () => helpers.assert.deepEqual(unproven, []));
}
