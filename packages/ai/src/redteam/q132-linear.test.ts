import { describe, expect, it } from "vitest";
import { parseCaptureFixture, tiedBefore, tiedBeforeAt, twoVisibleWords, visibleWorkText } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// Q132: a run-on note whose clause never closes ("Fit door £100, hang on, hang on, …") took 3-4 s in the spoken reader
// because two clause checks re-read the whole clause at every position. They now read only what they need.
const fill = (head: string, unit: string, size = 49_990, tail = "x") => (head + unit.repeat(Math.ceil((size - head.length) / unit.length))).slice(0, size) + tail;
const timed = (read: (id: string, text: string) => unknown, text: string) => {
  const start = performance.now();
  try { read("s", text); } catch { /* a structure refusal is fine; only the time matters */ }
  return performance.now() - start;
};

describe("Q132 long run-on clauses read in linear time", () => {
  it.each([
    ["repeated 'hang on'", "Fit door £100, ", "hang on, "],
    ["repeated 'fit the'", "Fit door £100, ", "fit the "],
  ])("%s", (_name, head, unit) => {
    const long = fill(head, unit), short = fill(head, unit, 5_000);
    for (const read of [parseCaptureFixture, readSpokenJob]) {
      timed(read, short);
      // Ten times the text must take about ten times as long, not a hundred (the old reader re-read the whole clause
      // at every position: 1.5-4 s locally). A ratio holds on a slow or busy CI runner where a fixed budget does not.
      const ratio = timed(read, long) / Math.max(timed(read, short), 5);
      expect(ratio).toBeLessThan(40);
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
