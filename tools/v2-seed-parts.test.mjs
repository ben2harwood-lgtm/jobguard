// Merge-speed (Ben, 15 Dec 2026): the V2 seed suite runs in parts, one fresh stack each (tools/v2/test/seed-parts.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { EVERY_PART, FL_ROW_PARTS, SEED_PARTS, seedFloor, seedParts, selectedPart } from "./v2/test/seed-parts.mjs";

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

// SEED-REG (22 Dec 2026): a throw while the seed suite registers must fail the run, not drop the tests after it.
test("SEED-REG: a run whose registration throws part-way exits non-zero and names the file", () => {
  const fixture = new URL("./v2/test/fixtures/seed-reg-throw.mjs", import.meta.url);
  const run = spawnSync(process.execPath, ["--test", fixture.pathname], { encoding: "utf8", env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "NODE_TEST_CONTEXT")), V2_SEED_PART: "" } });
  const output = run.stdout + run.stderr;
  assert.notEqual(run.status, 0, output);
  assert.match(output, /seed-reg-throw\.mjs stopped registering after 2 tests/u, output);
  assert.match(output, /seed registration: 2 tests registered \(part 1 2, part 2 0, part 3 0, part 4 0, every part 0\); this run \(part 1\) runs 2/u, output);
  assert.match(output, /registered 2 tests, below the floor of 3/u, output);
  assert.doesNotMatch(output, /✔ never registered/u, "the test after the throw never ran");
});

test("SEED-REG: registration counts each part, says what this run runs, and checks the end and the floor", () => {
  const fake = fakeTest();
  const { test, seedPart, registration } = seedParts(fake.nodeTest, { selected: 2 });
  test("one a");
  seedPart(2);
  test("two a");
  test("two b");
  seedPart(EVERY_PART);
  test("catalog");
  assert.deepEqual(registration.counts(), { total: 4, kept: 3, parts: { 1: 1, 2: 2, 3: 0, 4: 0, [EVERY_PART]: 1 }, selected: 2, finished: false });
  assert.match(registration.summary(), /^seed registration: 4 tests registered \(part 1 1, part 2 2, part 3 0, part 4 0, every part 1\); this run \(part 2\) runs 3$/u);
  assert.throws(() => registration.check({ floor: 4 }), /stopped registering after 4 tests/u);
  registration.finish();
  assert.doesNotThrow(() => registration.check({ floor: 4 }));
  assert.throws(() => registration.check({ floor: 5 }), /registered 4 tests, below the floor of 5/u);
});

test("SEED-REG: the seed suite checks its registration and finishes on its last line", () => {
  const source = readFileSync(new URL("./v2/seed.integration.test.mjs", import.meta.url), "utf8");
  assert.match(source, /registration\.check\(\{ floor: seedFloor\(\), file: "tools\/v2\/seed\.integration\.test\.mjs" \}\)/u);
  const code = source.split("\n").filter(line => line.trim() && !line.trim().startsWith("//"));
  assert.equal(code.at(-1), "registration.finish();", "registration.finish() must stay the last line");
  // Sonnet review P2: three top-level tests come from imported files, outside the wrapper's count. Their imports stay.
  for (const file of ["pilot.integration.test.mjs", "p4-pilot-linked-practice.integration.test.mjs", "p1b-pilot-first-owner.integration.test.mjs"]) {
    assert.match(source, new RegExp(`^(?:const [^=]+= )?await import\\("\\./${file.replaceAll(".", "\\.")}"\\);`, "mu"), `the seed suite still imports ${file}`);
  }
});

test("SEED-REG: the floor is a whole number and may only be raised", () => {
  const floor = seedFloor();
  assert.ok(Number.isInteger(floor) && floor > 0, String(floor));
  let base;
  try {
    base = JSON.parse(execFileSync("git", ["show", "origin/v2/main:tools/v2/test/seed-floor.json"],
      { cwd: new URL("..", import.meta.url), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })).registered;
  } catch {
    base = undefined; // no base copy yet (this change adds the file), or no v2/main ref in this checkout
  }
  if (base !== undefined) assert.ok(floor >= base, `the floor went down from ${base} to ${floor}`);
});
