// V2-E8 (migration 2224): firm A/B proof for the crew day list table.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = { "v2 crew day list": [["app.v2_crew_day_list", "job_id"]] };

export function register(helpers) {
  const { test, assert, contexts } = helpers;
  const unproven = registerFirmChecks(helpers, "FL-E8", families);
  // The E8 tests just before the FL block leave sent lists on firm A's live job.
  test("FL-E8 firm check: the crew day list table had a firm A row to prove", async () => {
    await contexts();
    assert.deepEqual(unproven, []);
  });
}
