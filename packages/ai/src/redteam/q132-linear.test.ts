import { threadCpuUsage as cpuUsage } from "node:process";
import { describe, expect, it } from "vitest";
import { CaptureFixtureError, parseCaptureFixture, tiedBefore, tiedBeforeAt, twoVisibleWords, visibleWorkText } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// Q132: a run-on note whose clause never closes ("Fit door £100, hang on, hang on, …") took 3-4 s in the spoken reader
// because two clause checks re-read the whole clause at every position. They now read only what they need.
const fill = (head: string, unit: string, tail = "x") => (head + unit.repeat(Math.ceil((49_990 - head.length) / unit.length))).slice(0, 49_990) + tail;

describe("Q132 long run-on clauses read in linear time", () => {
  it.each([
    ["repeated 'hang on'", fill("Fit door £100, ", "hang on, ")],
    ["repeated 'fit the'", fill("Fit door £100, ", "fit the ")],
  ])("%s", (_name, text) => {
    for (const read of [parseCaptureFixture, readSpokenJob]) {
      // Best of three, so one slow moment on a busy CI runner can't fail it. ~0.5 s locally (was 3-4 s when quadratic);
      // shared GitHub runners have measured 0.9-0.95 s, so 1.5 s still catches the quadratic read with room to spare.
      let best = Infinity;
      for (let run = 0; run < 3; run += 1) {
        const start = cpuUsage();
        try { read("s", text); } catch (error) {
          if (!(error instanceof CaptureFixtureError && error.code === "FIXTURE_STRUCTURE_REQUIRED")) throw error;
        }
        const { user, system } = cpuUsage(start);
        best = Math.min(best, (user + system) / 1_000);
      }
      expect(best).toBeLessThan(1_500);
    }
  }, 30_000); // six timed reads; the 1.5 s best-of-three limit above is the real check, not this test timeout
});

describe("Q132 the bounded checks give the old answers", () => {
  const parts = ["the ", "a ", "and ", "then", " then", "and  then", "need", "needs ", "wants", "old", "new ", "fit ", "door", " ", "  ", "\t", "\n",
    "​", "­", "⁠", "ſ", "K", "İ", "😀", "\u{E0001}", ",", "£100", "x", "existing", "broken", "more", "it", "i", "we"];
  let seed = 7;
  const random = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  it("matches tiedBefore.test and the visible two-word split on 20,000 random clauses", () => {
    for (let round = 0; round < 20_000; round++) {
      let text = "";
      for (let k = 1 + random(12); k > 0; k--) text += parts[random(parts.length)];
      const start = random(text.length + 1);
      const end = start + random(text.length - start + 1);
      expect(tiedBeforeAt(text, start, end), JSON.stringify([text, start, end])).toBe(tiedBefore.test(text.slice(start, end)));
      expect(twoVisibleWords(text, start, end), JSON.stringify([text, start, end]))
        .toBe(visibleWorkText(text.slice(start, end)).trimEnd().split(/\s+/u).length >= 2);
    }
  });
});
