import { describe, expect, it } from "vitest";
import { parseCaptureFixture, tiedBefore, tiedBeforeAt, twoVisibleWords, visibleWorkText } from "../capture-fixture-parser.js";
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
      const start = performance.now();
      try { read("s", text); } catch { /* a structure refusal is fine; only the time matters */ }
      // ~0.15 s locally (was 1.5-4 s); CI runners are about three times slower.
      expect(performance.now() - start).toBeLessThan(750);
    }
  });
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
