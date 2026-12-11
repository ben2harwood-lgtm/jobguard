// V2-F1 (migration 2254): firm A/B proof for the task progress table.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = { "v2 task progress": [["app.v2_task_progress", "job_id"]] };

export function register(helpers) {
  const { test, assert, contexts } = helpers;
  const unproven = registerFirmChecks(helpers, "FL-F1", families);
  // The F1 tests just before the FL block leave Done, Blocked and Changed rows on firm A's jobs.
  test("FL-F1 firm check: the task progress table had a firm A row to prove", async () => {
    await contexts();
    assert.deepEqual(unproven, []);
  });
}
