// CW-22 guided first job (migration 2345): firm A/B proof for the practice job mark.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = {
  "practice job mark": [["app.v2_practice_job", "job_id"]],
};

export function register(helpers) {
  const { test, assert, contexts } = helpers;
  const unproven = registerFirmChecks(helpers, "FL-CW22", families);
  // The CW-22 tests before this one mark firm A practice jobs.
  test("FL-CW22 firm check: the mark table had a firm A row to prove", async () => {
    await contexts();
    assert.deepEqual(unproven, []);
  });
}
