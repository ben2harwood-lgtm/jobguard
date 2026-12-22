// Merge-speed (Ben, 15 Dec 2026): the V2 seed suite runs in parts, one fresh stack each (tools/v2/test/seed-parts.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { EVERY_PART, FL_ROW_PARTS, SEED_PARTS, seedParts, selectedPart } from "./v2/test/seed-parts.mjs";

const fakeTest = () => {
  const ran = [], skipped = [];
  const nodeTest = name => ran.push(name);
  nodeTest.skip = name => skipped.push(name);
  nodeTest.todo = () => {};
  nodeTest.only = () => {};
  return { nodeTest, ran, skipped };
};

test("V2_SEED_PART is unset (every test) or a part number; anything else is refused", () => {
  assert.equal(selectedPart(undefined), undefined);
  assert.equal(selectedPart(""), undefined);
  assert.equal(selectedPart("1"), 1);
  assert.equal(selectedPart(String(SEED_PARTS)), SEED_PARTS);
  for (const bad of ["0", String(SEED_PARTS + 1), "seed", "1.5", "-1"]) assert.throws(() => selectedPart(bad), /V2_SEED_PART/u, bad);
});

test("a part keeps its own tests and every-part tests, and skips the rest; no part means every test", () => {
  const register = selected => {
    const fake = fakeTest();
    const { test, seedPart } = seedParts(fake.nodeTest, { selected });
    test("chain a");
    seedPart(2);
    test("two a");
    seedPart(EVERY_PART);
    test("catalog");
    test("FL-D1 firm check: the measurement table had a firm A row to prove");
    test("FL-DF6A firm check: the import table had a firm A row to prove");
    seedPart(1);
    test("chain b");
    return fake;
  };
  const all = register(undefined);
  assert.equal(all.ran.length, 6);
  assert.deepEqual(all.skipped, []);
  const one = register(1);
  assert.deepEqual(one.ran, ["chain a", "catalog", "FL-D1 firm check: the measurement table had a firm A row to prove", "chain b"]);
  const two = register(2);
  assert.deepEqual(two.ran, ["two a", "catalog", "FL-DF6A firm check: the import table had a firm A row to prove"]);
  assert.equal(two.skipped.length, 3);
});

test("a bad part, or a firm A row check with no part named, is refused when the suite registers", () => {
  const { test, seedPart } = seedParts(fakeTest().nodeTest, { selected: 1 });
  assert.throws(() => seedPart(0), /not a part/u);
  assert.throws(() => seedPart(SEED_PARTS + 1), /not a part/u);
  assert.throws(() => test("FL-NEW firm check: a table had a firm A row to prove"), /FL_ROW_PARTS/u);
});

test("the seed suite only names real parts, and every FL slice with a firm A row check has its part", () => {
  const source = readFileSync(new URL("./v2/seed.integration.test.mjs", import.meta.url), "utf8");
  const marks = [...source.matchAll(/^seedPart\(([^)]*)\);/gmu)].map(match => match[1]);
  assert.ok(marks.length > 0);
  for (const mark of marks) assert.ok(mark === "EVERY_PART" || (Number(mark) >= 1 && Number(mark) <= SEED_PARTS), mark);
  const used = new Set(marks.filter(mark => mark !== "EVERY_PART").map(Number));
  assert.deepEqual([...used].sort(), Array.from({ length: SEED_PARTS }, (_, index) => index + 1), "every part has tests");
  const dir = new URL("./v2/firm-lock/", import.meta.url);
  const slices = readdirSync(dir).filter(name => /^FL-.*\.checks\.mjs$/u.test(name))
    .filter(name => /had a firm A row to prove/u.test(readFileSync(new URL(name, dir), "utf8")))
    .map(name => name.replace(/\.checks\.mjs$/u, ""));
  for (const slice of slices) assert.ok(slice in FL_ROW_PARTS, `${slice} needs a part in FL_ROW_PARTS`);
});

test("CI runs one seed job per part, and the journey", () => {
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const parts = Array.from({ length: SEED_PARTS }, (_, index) => `"${index + 1}"`);
  assert.ok(workflow.includes(`        part: [${parts.join(", ")}, "journey"]\n`), "the v2-seed matrix lists every part");
});
