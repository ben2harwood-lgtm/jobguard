// SEED-REG fixture (tools/v2-seed-parts.test.mjs runs it with node --test): the top level throws part-way through
// registering, the way a misnamed firm-lock check or a check file that fails to load does in the seed suite.
import { after, test as nodeTest } from "node:test";
import { seedParts } from "../seed-parts.mjs";

const { test, registration } = seedParts(nodeTest, { selected: 1 });
after(() => {
  console.log(registration.summary());
  registration.check({ floor: 3, file: "seed-reg-throw.mjs" });
});
test("registered before the throw", async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
for (const name of ["first", "second"]) {
  await import("node:path");
  if (name === "second") test("FL-UNNAMED firm check: a table had a firm A row to prove", () => {});
  test(`registered in the loop: ${name}`, () => {});
}
test("never registered", () => {});
registration.finish();
