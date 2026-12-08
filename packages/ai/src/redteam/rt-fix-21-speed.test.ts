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
    // #1260 pre-review P1: repeated room-change cue words.
    ["#1260: repeated cue words", fill("", "moving on ")],
    ["#1260: repeated back", fill("now ", "back ")],
    ["#1260: repeated cue words before a room", fill("", "now back to the whole ")],
    ["SQ-ST-04 (#1310 P1-1): discount cues with an open 'if they'", fill("Fit door £100. ", "knock fifty off if they pay ")],
    ["SQ-ST-04 (#1310 P1-1): repeated 'discounted'", fill("Fit door £100. ", "discounted ")],
    ["SQ-ST-04 (#1310 P1-1): repeated half price", fill("Fit gate £100. ", "do the gate half price do do ")],
    ["SQ-ST-04 (#1310 P1-1): repeated knock off", fill("Fit door £100. ", "knock fifty off ")],
    ["SQ-ST-04 (#1310 P1-1): repeated round down", fill("Fit gate £100. ", "round the gate down ")],
    ["SQ-ST-04 (#1310 P1-1): repeated cash price", fill("Fit worktop £500 ", "or four fifty if it's cash ")],
    ["SQ-ST-03: repeated provisional sums", fill("Fit door £100 ", "allow a provisional sum of £50 ")],
    ["SQ-ST-03: repeated about and a price", fill("Fit door ", "about £50 about ")],
    ["SQ-ST-03: repeated spoken ranges", fill("Fit door ", "two to three hundred quid ")],
    ["SQ-ST-03: repeated 'between' with no 'and'", fill("Fit door £100 ", "between ten ")],
  ])("%s", (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(50_000);
    for (const read of [parseCaptureFixture, readSpokenJob]) {
      const start = performance.now();
      try { read("s", text); } catch { /* a structure refusal is fine; only the time matters */ }
      expect(performance.now() - start).toBeLessThan(1_000);
    }
  });
});
