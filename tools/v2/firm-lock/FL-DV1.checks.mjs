// V2-DV1 (migration 2185): firm A/B proof for the diary share table.
import { readFileSync } from "node:fs";
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = { "v2 diary share": [["app.v2_diary_share", "job_id"]] };

export function register(helpers) {
  const { test, assert, admin } = helpers;
  // The DV1 tests run after this file is registered, so this check may have no firm A row yet; the DV1
  // second-firm test is the row proof (firm B reads and marks none of firm A's notes).
  registerFirmChecks(helpers, "FL-DV1", families);

  test("FL-DV1: the diary share migration is safe to run twice", async () => {
    const policies = async () => (await admin.query(
      "SELECT polname, polpermissive, pg_get_expr(polqual, polrelid) AS q FROM pg_policy WHERE polrelid = 'app.v2_diary_share'::regclass ORDER BY 1")).rows;
    const before = await policies();
    assert.deepEqual(before.map(row => [row.polname, row.polpermissive]),
      [["v2_diary_share_runtime", true], ["v2_practice_firm", false]]);
    await admin.query(readFileSync(new URL("../../../packages/db/migrations/2185_v2_diary_share.sql", import.meta.url), "utf8"));
    assert.deepEqual(await policies(), before);
  });
}
