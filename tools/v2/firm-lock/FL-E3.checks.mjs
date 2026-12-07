// V2-E3 (migration 2126): firm A/B proof for the stock delivery table.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = { "v2 stock": [["app.v2_stock_delivery", "job_id"]] };

export function register(helpers) {
  const { test, assert, contexts } = helpers;
  const unproven = registerFirmChecks(helpers, "FL-E3", families);
  // The E3 tests before this one leave forecasts and receipts on firm A's job.
  test("FL-E3 firm check: the stock table had a firm A row to prove", async () => {
    await contexts();
    assert.deepEqual(unproven, []);
  });
}
