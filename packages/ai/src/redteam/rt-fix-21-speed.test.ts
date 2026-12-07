import { describe, expect, it } from "vitest";
import { parseCaptureFixture, revisedPriceLines } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// RT-FIX-21 items 0, 6 and 12: long notes at the 50,000-character limit read in well under a second (they took 3-6 s).
const fill = (head: string, unit: string, tail = "x") => (head + unit.repeat(Math.ceil((49_990 - head.length) / unit.length))).slice(0, 49_990) + tail;
describe("RT-FIX-21 speed at the input limit", () => {
  it.each([
    ["0: number words without a unit (spoken-amount scan)", fill("Fit door ", "one ")],
    ["0: number words with 'and'", fill("Fit door ", "one and ")],
    ["0: a room total followed by number words", fill("Kitchen all in £500 ", "two hundred and ")],
    ["6: a long suffix of spaces, tabs and 'for' (customer clause scan)", fill("Paint walls for \t", " \t for")],
    ["6 (repair 4): one whitespace run after 'for' (customer clause scan)", fill("Paint walls for Mr Example", " ")],
    ["6 (repair 4): many 'for' clauses each before a whitespace run", fill("", "for Mr Example" + " ".repeat(400))],
    ["12: repeated total phrases in one clause", fill("", "Kitchen all in £500 and ")],
    ["12: repeated whole-job phrases", fill("", "for the whole job one ")],
    ["SQ-ST-05: repeated corrections after one price", fill("Fit door £100. ", "sorry, two hundred ")],
    ["SQ-ST-05: repeated unsure prices", fill("Fit door £100 ", "or was it ninety ")],
    ["SQ-ST-05: repeated item again", fill("Item one, fit door £100. ", "item one again, ninety ")],
    ["SQ-ST-05: repeated 'I said … but'", fill("Fit door £100. ", "I said ten but ")],
  ])("%s", (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(50_000);
    for (const read of [parseCaptureFixture, readSpokenJob]) {
      const start = performance.now();
      try { read("s", text); } catch { /* a structure refusal is fine; only the time matters */ }
      expect(performance.now() - start).toBeLessThan(1_000);
    }
  });
});

// SQ-ST-05 (#1315): "Fit door £100, hang on, £120, hang on, £120, …" at the limit. Both readers already take ~1 s on CI
// for this shape before the correction pass (base cost in plainDraft/checkSpokenNumbers, tracked separately), so the
// correction pass itself is timed here: one cue per clause, linear in the note.
it("SQ-ST-05: the correction pass stays linear on repeated 'hang on' with prices", () => {
  const text = fill("Fit door £100, ", "hang on, £120, ");
  const rows = [{ description: "Fit door", pence: 10000, count: 1, start: 0 }];
  for (let at = text.indexOf("£120"); at >= 0 && rows.length < 2_000; at = text.indexOf("£120", at + 1)) rows.push({ description: "hang on", pence: 12000, count: 1, start: at - 9 });
  const start = performance.now();
  revisedPriceLines(text, rows);
  expect(performance.now() - start).toBeLessThan(250);
});
