// Fixture for tools/v2-browser-shards.test.mjs: one test passes, one skips, so the file exits 0 but must not pass.
import test from "node:test";
test("passes", () => {});
test("skips", t => { t.skip("a tool is missing"); });
