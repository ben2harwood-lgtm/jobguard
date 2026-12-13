import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SEED_SHARD_BOUNDARIES, parseSeedShard, shardSeedTests } from "./v2/test/seed-shard.mjs";

function fakeTest() {
  const calls = [];
  const fn = (name, ...rest) => { calls.push({ name, options: typeof rest[0] === "object" ? rest[0] : undefined }); };
  return { fn, calls };
}
const names = ["a", "b", "B1", "c", "B2", "d", "e"];

test("unset runs every test unchanged", () => {
  const { fn } = fakeTest();
  assert.equal(shardSeedTests(fn, undefined, ["B1", "B2"]).test, fn);
  assert.equal(shardSeedTests(fn, "", ["B1", "B2"]).test, fn);
});

test("each part runs one contiguous block and skips the rest; every test runs in exactly one part", () => {
  const ran = [];
  for (const part of [1, 2, 3]) {
    const { fn, calls } = fakeTest();
    const { test: t, check } = shardSeedTests(fn, `${part}/3`, ["B1", "B2"]);
    for (const name of names) t(name, async () => {});
    check();
    assert.deepEqual(calls.map((c) => c.name), names, "every test is still registered, so counts match");
    ran.push(calls.filter((c) => !c.options?.skip).map((c) => c.name));
  }
  assert.deepEqual(ran, [["a", "b"], ["B1", "c"], ["B2", "d", "e"]]);
});

test("options are kept and a skip reason names the part", () => {
  const { fn, calls } = fakeTest();
  const { test: t } = shardSeedTests(fn, "1/3", ["B1", "B2"]);
  t("a", { timeout: 5 }, async () => {});
  t("B1", { timeout: 7 }, async () => {});
  assert.equal(calls[0].options.timeout, 5);
  assert.deepEqual(calls[1].options, { timeout: 7, skip: "V2 seed part 2/3" });
});

test("a renamed or reordered boundary fails loudly", () => {
  const { fn } = fakeTest();
  const missing = shardSeedTests(fn, "1/3", ["B1", "B2"]);
  for (const name of ["a", "B1", "c"]) missing.test(name, async () => {});
  assert.throws(() => missing.check(), /boundaries not found.*B2/u);
  const reordered = shardSeedTests(fn, "1/3", ["B1", "B2"]);
  assert.throws(() => reordered.test("B2", async () => {}), /out of order/u);
});

test("bad shard values are refused", () => {
  for (const value of ["0/4", "5/4", "2/3", "x", "1/4/2", "-1/4"]) assert.throws(() => parseSeedShard(value), /V2_SEED_SHARD/u, value);
  assert.deepEqual(parseSeedShard("4/4"), { part: 4, parts: 4 });
});

test("every boundary is a top-level test of the seed suite, in order", () => {
  const source = readFileSync(new URL("./v2/seed.integration.test.mjs", import.meta.url), "utf8");
  let from = 0;
  for (const name of SEED_SHARD_BOUNDARIES) {
    const at = source.indexOf(`\ntest(${JSON.stringify(name)},`, from);
    assert.ok(at > from, `boundary not found as a top-level test after the previous one: ${name}`);
    from = at;
  }
});
