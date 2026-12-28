// Q144 DF-13 (migration 2247): firm A/B proof for the words said for an extra.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = {
  "spoken extras": [["app.v2_variation_capture", "job_id"]],
};

export function register(helpers) {
  const { test, assert, contexts } = helpers;
  const unproven = registerFirmChecks(helpers, "FL-Q144", families);
  // The Q144 tests before this one leave spoken extras on a firm A job.
  test("FL-Q144 firm check: the link table had a firm A row to prove", async () => {
    await contexts();
    assert.deepEqual(unproven, []);
  });
}
