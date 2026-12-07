// V2-E6 (migration 2190): firm A/B proof for the applied-swap record.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = { "v2 swap tell": [["app.v2_swap_tell", "job_id"]] };

export function register(helpers) {
  const { test, assert, contexts } = helpers;
  const unproven = registerFirmChecks(helpers, "FL-E6", families);
  // The E6 tests just before the FL block leave an applied swap on firm A's job.
  test("FL-E6 firm check: the swap record table had a firm A row to prove", async () => {
    await contexts();
    assert.deepEqual(unproven, []);
  });
}
