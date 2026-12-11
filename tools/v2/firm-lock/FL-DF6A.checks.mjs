// Q151 V2-DF-6a (migration 2249): firm A/B proof for imported customers. Customer and site revisions are proved by
// 2106's party rule (practice-catalog.json); the "Q151" seed tests prove an imported one is its firm's alone.
import { registerFirmChecks } from "./checks-lib.mjs";

export const families = { "imported customers": [["app.v2_imported_party", "customer_id"]] };

export function register(helpers) {
  const { test, assert, contexts } = helpers;
  const unproven = registerFirmChecks(helpers, "FL-DF6A", families);
  // The Q151 tests before this one leave firm A's imported customers.
  test("FL-DF6A firm check: the import table had a firm A row to prove", async () => {
    await contexts();
    assert.deepEqual(unproven, []);
  });
}
