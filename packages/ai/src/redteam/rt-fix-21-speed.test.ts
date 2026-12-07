import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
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
    // SQ-ST-08: the run-on job check after a priced clause.
    ["SQ-ST-08: many run-on priced jobs", fill("", "fit the door £680, decking at the back £1,150, ")],
    ["SQ-ST-08: run-on jobs said in number words", fill("", "the walls four hundred and forty, and the ceiling two grand, ")],
    ["SQ-ST-08: long work names after a price", fill("Fit door £200, ", "and the very long name of a job here ")],
    ["SQ-ST-08: rates and said wholes before joins", fill("", "slates at twelve pound a slate, that's two hundred, ")],
  ])("%s", (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(50_000);
    for (const read of [parseCaptureFixture, readSpokenJob]) {
      const start = performance.now();
      try { read("s", text); } catch { /* a structure refusal is fine; only the time matters */ }
      expect(performance.now() - start).toBeLessThan(1_000);
    }
  });
});
