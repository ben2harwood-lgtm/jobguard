// G3 seed journeys leave releases and customer receipts on firm A's jobs.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = { "handover releases and receipts": [
  ["app.v2_handover_release", "job_id"], ["app.v2_handover_acknowledgement", "job_id"],
] };

export function register(helpers) {
  const unproven = registerFirmChecks(helpers, "FL-G3", families);
  helpers.test("FL-G3: firm A had both releases and receipts to prove", () => helpers.assert.deepEqual(unproven, []));
}
