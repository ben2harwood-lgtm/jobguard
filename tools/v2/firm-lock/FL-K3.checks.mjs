// V2-K3 (migration 2130): firm A/B proof for the Friday update table.
import { readFileSync } from "node:fs";
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = { "v2 friday update": [["app.v2_friday_update", "job_id"]] };

export function register(helpers) {
  const { test, assert, admin } = helpers;
  // The K3 tests run after this file is registered, so this check may have no firm A row yet; the K3
  // second-firm test at the end of the suite is the row proof (firm A reads its rows, firm B none).
  registerFirmChecks(helpers, "FL-K3", families);

  test("FL-K3: the Friday update migration is safe to run twice", async () => {
    const policies = async () => (await admin.query(
      "SELECT polname, polpermissive, pg_get_expr(polqual, polrelid) AS q FROM pg_policy WHERE polrelid = 'app.v2_friday_update'::regclass ORDER BY 1")).rows;
    const before = await policies();
    assert.deepEqual(before.map(row => [row.polname, row.polpermissive]),
      [["v2_friday_update_runtime", true], ["v2_practice_firm", false]]);
    await admin.query(readFileSync(new URL("../../../packages/db/migrations/2130_v2_friday_update.sql", import.meta.url), "utf8"));
    assert.deepEqual(await policies(), before);
  });
}
