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
    // SQ-ST-07: the part-price scan (labour, materials, possessive part nouns and stated wholes).
    ["SQ-ST-07: repeated labour and materials halves", fill("Tile the splashback, ", "labour sixty pounds and materials forty, ")],
    ["SQ-ST-07: repeated part words without figures", fill("Tile the splashback, ", "labour's materials and ")],
    ["SQ-ST-07: repeated possessive part nouns", fill("Tile the splashback £200 ", "the grout's forty and ")],
    ["SQ-ST-07: many part-priced lines", fill("", "Tile the splashback, labour £60 and materials £40. ")],
    ["SQ-ST-07: repeated stated wholes", fill("Tile the splashback, labour £120 ", "so a hundred and ")],
  ])("%s", (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(50_000);
    for (const read of [parseCaptureFixture, readSpokenJob]) {
      const start = performance.now();
      try { read("s", text); } catch { /* a structure refusal is fine; only the time matters */ }
      expect(performance.now() - start).toBeLessThan(1_000);
    }
  });
});
