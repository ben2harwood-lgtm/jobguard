import { describe, expect, it } from "vitest";
import { bareAmountBatch } from "@jobguard/core";
import { extractCaptureFixture } from "../capture.js";
import { withBareAmounts } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// CW-01 (UX-1, 18 Dec walk): "Fit new units 1800." A plain figure ending a work sentence is pre-filled as that line's
// price and asked with Q137's "with no pounds" question, so the row stays blocked until the builder taps
// "Yes, £1,800 is right". Anything that could be something else keeps asking, with the price left empty.
const sourceId = "00000000-0000-4000-8000-000000000001";
const bare = /with no pounds\. Is that (£[\d,]+) for “([^”]*)”\?/u;

async function read(text: string) {
  const proposal = await extractCaptureFixture(sourceId, text, "cw01");
  const reader = readSpokenJob(sourceId, text);
  return {
    lines: proposal.lines.map(line => [line.description.value, line.unitPricePence.value] as const),
    asked: proposal.questions.map(q => bare.exec(q.question.value)).filter(m => m !== null).map(m => [m[2], m[1]] as const),
    reader: reader.lines.map(line => line.unitPricePence.value),
  };
}

describe("CW-01 a trailing figure is pre-filled and asked", () => {
  it("the 18 Dec sentence: units, splashback and clean up are pre-filled, each with its own confirm question", async () => {
    const { lines, asked, reader } = await read("Rip out the old units. Fit new units 1800. Tile the splashback 350. Skip hire 280. Make good and clean up 150.");
    expect(lines).toEqual([["Rip out the old units", null], ["Fit new units", 180000], ["Tile the splashback", 35000],
      // Not a work phrase on its own, so it is asked as today (see the one-item packet, 22 Dec).
      ["Skip hire 280", null],
      // "and" splits the clause before this rule runs; the rule prices only the part the figure ends.
      ["Make good", null], ["clean up", 15000]]);
    expect(asked).toEqual([["Fit new units", "£1,800"], ["Tile the splashback", "£350"], ["clean up", "£150"]]);
    expect(reader).toEqual(expect.arrayContaining([180000, 35000, 15000]));
  });
  it.each([
    ["Fit new units 1800.", "Fit new units", 180000],
    ["Tile the splashback, 350.", "Tile the splashback", 35000],
    ["Fix the gate latch, pound sign 35.", "Fix the gate latch, pound sign", 3500],
  ])("%s", async (text, words, pence) => {
    const { lines, asked } = await read(text);
    expect(lines.filter(([, price]) => price !== null).map(([, price]) => price)).toEqual([pence]);
    expect(asked.map(([name]) => name)).toEqual([expect.stringContaining(words.split(",")[0]!)]);
  });
});

describe("CW-01 keeps asking, with no price, whenever the figure could be something else", () => {
  it.each([
    "Paint the hallway about 400.", // hedged
    "Supply about 400 quid for the skip.",
    "Boiler fitted 2010.", // a year
    "Fit the worktop 3000.", // a size in millimetres
    "Start at 1800.", // a time
    "Replace 3 doors 450.", // a count in the sentence
    "Paint the walls 300 or 350.", // two figures
    "Fit new units 1,800.", // not a plain figure
    "Fit new units 1800 each.", // a rate
    "Plaster the ceiling 450 plus VAT.", // VAT words after it
    "Paint the floor for 240.", // "for" before it: asked as today
    "Tile the floor 60.", // under £100 on measured work
    "Paint the hall 300. Paint flat 300.", // the same figure is a flat number elsewhere
    // Codex Z5-1: a decimal or a measure that starts with the same digits is not this figure, and does not make it safe.
    "Fit new units 1800.5 mm. Paint flat 1800.",
    "Fit new units 1800.5. Paint the hall 1800.",
    // Codex Z5-2: the same figure said twice is open everywhere, however it is said the second time.
    "Fit new units 1800. Fit new cupboards 1800.",
    "Fit new units 1800. Deposit £1800.",
    "Fit new units 1800. Wall is 2400,1800 high.",
    "Fit new units 1800. Hall.1800 long.",
    // Codex Z8: a grouped number is read every way it can be, so the repeat still counts.
    "Fit new units 1800. Allowance 1,800.5 used.",
    "Fit new units 1800. Deposit £1,800.00 paid.",
    "Tile the splashback 300. Sizes 300,600,900 mm.",
  ])("%s", async text => {
    const { lines, asked } = await read(text);
    expect(lines.every(([, price]) => price === null)).toBe(true);
    expect(asked).toEqual([]);
  });
});

// Planner, 28 Dec walk: the one "Yes, all these prices are right" (CW-02, on v2/main) covers these figures with no
// change of its own: core's batch reads the same "with no pounds" question the rule asks, and lists each pre-filled row.
describe("CW-01 figures reach CW-02's one yes", () => {
  it("the walk's sentence: units, splashback and clean up are listed for the one tap; the rest are not", async () => {
    const proposal = await extractCaptureFixture(sourceId, "Rip out the old units. Fit new units 1800. Tile the splashback 350. Skip hire 280. Make good and clean up 150.", "cw01");
    const lines = proposal.lines.map((line, i) => ({ scopeItemId: `s${i}`, description: line.description.value, unitPricePence: line.unitPricePence.value, disposition: "accepted" }));
    const questions = proposal.questions.map((q, i) => ({ id: `q${i}`, question: q.question.value, answer: null, disposition: "unresolved" }));
    expect(bareAmountBatch(lines, questions).map(item => [item.line.description, item.pence])).toEqual([["Fit new units", 180000], ["Tile the splashback", 35000], ["clean up", 15000]]);
  });
});

// Codex Z5-2/Z5-3: numbers are read whole, once. "3001" is not a second "300", and a long note is read in one pass.
describe("CW-01 reads each number whole and once", () => {
  it("a 300 price stands beside a 3001 measure", async () => {
    const { lines } = await read("Tile the splashback 300. Hall is 3001 mm wide.");
    expect(lines.filter(([, price]) => price !== null)).toEqual([["Tile the splashback", 30000]]);
  });
  it("a note repeating the same figure thousands of times is read in one pass, and a long one prices none of it", async () => {
    // The bare-figure pass reads the whole note before the 100-line cap, so it is timed on a note at the 50,000 limit.
    const text = "Fit new units 1800. ".repeat(2400);
    const started = performance.now();
    withBareAmounts(text, () => null);
    expect(performance.now() - started).toBeLessThan(250);
    const { lines } = await read("Fit new units 1800. ".repeat(90));
    expect(lines.every(([, price]) => price === null)).toBe(true);
  });
});
