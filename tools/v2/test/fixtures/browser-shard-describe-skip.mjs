// Fixture for tools/v2-browser-shards.test.mjs: a skipped group, which node:test leaves out of its skipped count.
import { describe, it } from "node:test";
it("passes", () => {});
describe.skip("a skipped group", () => { it("never runs", () => {}); });
