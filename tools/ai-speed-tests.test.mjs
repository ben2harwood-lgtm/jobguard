// packages/ai/speed-tests.json lists the AI tests that time a read against a fixed limit; CI runs them alone so the rest
// of the suite can't slow them past it. A new timed test left off the list would run in the crowd again, and a listed
// file that no longer exists would silently run nowhere, so both are refused here.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

const root = new URL("../packages/ai/", import.meta.url);
const listed = JSON.parse(readFileSync(new URL("speed-tests.json", root), "utf8")).files;
const timing = /performance\.now\(|cpuUsage\(|hrtime|Date\.now\(\)/u;

function testFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? testFiles(path) : /\.(test|spec)\.tsx?$/u.test(entry.name) ? [path] : [];
  });
}

test("every AI test file that reads a clock is on the speed list, and every listed file exists", () => {
  const base = new URL(".", root).pathname;
  const timed = testFiles(new URL("src/", root).pathname).filter(path => timing.test(readFileSync(path, "utf8")))
    .map(path => relative(base, path).split("\\").join("/")).sort();
  assert.deepEqual([...listed].sort(), timed);
  for (const file of listed) assert.ok(existsSync(new URL(file, root)), file);
  assert.equal(new Set(listed).size, listed.length, "no file listed twice");
});

test("CI leaves the speed files out of the main run and runs them alone afterwards", () => {
  const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const main = ci.indexOf("      - env: { JOBGUARD_AI_SPEED_TESTS: skip }\n        run: pnpm exec turbo run test --filter='!@jobguard/db'\n");
  const alone = ci.indexOf("      - name: AI speed tests, alone\n        env: { JOBGUARD_AI_SPEED_TESTS: only }\n        run: pnpm --filter @jobguard/ai test\n");
  assert.ok(main > 0 && alone > main, "the skip run comes first, then the alone run");
  const turbo = JSON.parse(readFileSync(new URL("../turbo.json", import.meta.url), "utf8"));
  assert.ok(turbo.tasks.test.env.includes("JOBGUARD_AI_SPEED_TESTS"), "turbo passes the mode to the test task");
});
