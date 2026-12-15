import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";
import { loadSqSt, wrongFigures, type SqStCase } from "./sq-st-regression.js";

// Q137 (Ben, 8 Dec: "builder won't say pounds"): "Fit new toilet, one hundred and fifty" saves £150 on that row. A bare
// spoken amount is pounds only when nothing else fits; a size, time, count, code or a note that changes its prices as
// a whole leaves it open with a question, as before.
const sourceId = "00000000-0000-4000-8000-000000000001";
const cases = loadSqSt("Q137-bare-amounts.v1.json") as (SqStCase & { saves_pence?: number[] })[];

async function prices(text: string) {
  const proposal = await extractCaptureFixture(sourceId, text, "q137");
  const reader = readSpokenJob(sourceId, text);
  return { capture: proposal.lines.map(line => line.unitPricePence.value), reader: reader.lines.map(line => line.unitPricePence.value) };
}

describe("Q137 stress quotes: no bare amount is saved where the answer key leaves it open", () => {
  it.each(cases.map(item => [item.id, item] as const))("%s", async (_id, item) => {
    expect(await wrongFigures(item)).toEqual([]);
    if (!item.saves_pence) return;
    const { capture, reader } = await prices(item.text);
    for (const pence of item.saves_pence) {
      expect(capture, `capture saves ${pence}`).toContain(pence);
      expect(reader, `reader saves ${pence}`).toContain(pence);
    }
  });
});

describe("Q137 a bare amount after the work is its price", () => {
  it.each([
    ["Fit new toilet, one hundred and fifty", [15000]],
    ["Fit new toilet, one hundred and fifty.", [15000]],
    ["Fit new toilet, one hundred and fifty. Tile the floor, four hundred.", [15000, 40000]],
    ["Fit the extractor fan, two hundred and forty.", [24000]],
    ["Plaster the back bedroom, six hundred and fifty.", [65000]],
    ["Fit the new boiler, one thousand eight hundred.", [180000]],
    ["Fit the shelf, a hundred and twenty.", [12000]],
    // Saying "pounds" reads as it always did.
    ["Fit new toilet, one hundred and fifty pounds.", [15000]],
    // Another sentence's open number never blocks a priced one.
    ["Fit new toilet, one hundred and fifty. Two bedrooms, three.", [15000, null]],
  ] as const)("%s", async (text, expected) => {
    const { capture, reader } = await prices(text);
    expect(capture).toEqual(expected);
    expect(reader).toEqual(expected);
  });
});

describe("Q137 a bare number that is not a price stays open", () => {
  it.each([
    // A quantity with a unit, a size, a time, a duration, a date, a phone number or code.
    "Lay the hallway carpet, twelve square metres.",
    "Tile the floor, three metres by four.",
    "Fit the wardrobe, Tuesday at ten.",
    "Fit the wardrobe, two days.",
    "Fit the wardrobe, twenty minutes.",
    "Fit the wardrobe, the fifteenth.",
    "Fit the wardrobe, call me on oh seven seven one two.",
    "Fit new toilet, five.",
    // A count with an amount and no "each" or "for all", and things priced one by one with no count.
    "Fit three sockets, one hundred and fifty.",
    "Paint two bedrooms, three hundred.",
    "Fit the sockets, one hundred and fifty.",
    "Fit the radiators, forty five.",
    // Two bare numbers, a number said before the work, and no comma to place it.
    "Fit new toilet, one hundred and fifty, two hundred.",
    "One hundred and fifty, fit new toilet.",
    "Fit new toilet one hundred and fifty",
    // A note that changes its prices as a whole, or doubts one.
    "Fit new toilet, one hundred and fifty. Call it two hundred for the lot.",
    "Fit new toilet, one hundred and fifty. Knock ten off.",
    "Fit new toilet, one hundred and fifty... or was it one eighty.",
  ])("%s", async text => {
    const { capture, reader } = await prices(text);
    expect(capture.every(pence => pence === null), `capture ${capture}`).toBe(true);
    expect(reader.every(pence => pence === null), `reader ${reader}`).toBe(true);
  });
});

describe("Q137 speed at the input limit", () => {
  const fill = (unit: string) => unit.repeat(Math.ceil(49_990 / unit.length)).slice(0, 49_990);
  it.each([
    ["a bare price in every sentence", fill("Fit door, one hundred. ")],
    ["a comma and number words with no stop", fill("Fit door, one hundred and ")],
    ["a comma before a long run of spaces", "Fit door," + " ".repeat(49_980) + "one"],
    ["commas and spaces", fill(", ")],
  ])("%s", (_name, text) => {
    for (const read of [parseCaptureFixture, readSpokenJob]) {
      // Best of three with headroom: ~0.45 s locally for the slowest shape, but one read on a loaded CI runner took 2.2 s.
      // A quadratic scan of 50,000 characters takes many seconds on every attempt.
      let best = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const start = performance.now();
        try { read("s", text); } catch { /* a structure refusal is fine; only the time matters */ }
        best = Math.min(best, performance.now() - start);
      }
      expect(best).toBeLessThan(2_000);
    }
  }, 60_000);
});

// Q136-F1 (mishearing pack): a recogniser's "and" heard as "in" or "'n'" leaves the number read in part, so the row
// stays open instead of saving £50.
describe("Q136-F1 a number joined by a misheard 'and' is never saved in part", () => {
  it.each(["Fit the door, two hundred in fifty pounds.", "Fit the door, two hundred 'n' fifty pounds.", "fit the door two hundred in fifty pounds"])("%s", async text => {
    const { capture, reader } = await prices(text);
    expect(capture).toEqual([null]);
    expect(reader).toEqual([null]);
  });
});

// Q137 pre-review round 3 (final, coordinator ruling): a bare amount that is saved as pounds always carries a confirm
// question on its row, so a size said bare ("a 762 door") is never kept silently. Each note here is open or asks.
describe("Q137 a bare amount is never saved without a confirm question", () => {
  it.each([
    "Fit the internal door, seven hundred and sixty two.", "Fit the front door, eight hundred and thirty eight.",
    "Fit the shower tray, seven hundred and sixty.", "Fit the window, six hundred and thirty.", "Fit the window, nine hundred and ten.",
    "Fit the radiator, three hundred and fifty.", "Fit the vanity unit, six hundred.", "Fit the base unit, five hundred.",
    "Fit the sink unit, one thousand.", "Fit the basin, five hundred.", "Fit the basin, six hundred.", "Fit the cooker, six hundred.",
    "Fit the hob, six hundred.", "Fit the cooker hood, six hundred.", "Fit the dishwasher, six hundred.", "Fit the extractor hood, nine hundred.",
    "Fit the towel rail, eight hundred.", "Fit the heated towel rail, twelve hundred.", "Fit the sliding wardrobe, eighteen hundred.",
    "Fit the breakfast bar, eighteen hundred.", "Fit the island, two thousand four hundred.", "Fit the worktop, four thousand one hundred.",
    "Fit the bifold, three thousand.", "Fit the Velux, seven hundred and eighty.", "Fit the skylight, five hundred.",
    "Fit the loft hatch, six hundred.", "Fit the mirror, six hundred.", "Fit the shelf, nine hundred.", "Fit the splashback, six hundred.",
    "Fit the kitchen sink, one thousand.", "Fit the boiler, twenty four hundred.", "Fit the electric shower, one hundred and twenty.",
    "Fit the TV, a hundred and twenty.", "Lay the insulation, two hundred and seventy.", "Fit new toilet, one hundred and fifty.",
  ])("%s", async text => {
    const proposal = await extractCaptureFixture(sourceId, text, "q137");
    const reader = readSpokenJob(sourceId, text);
    const capAsks = proposal.questions.map(item => item.question.value).join("\n"), readerAsks = reader.questions.map(item => item.text).join("\n");
    for (const line of proposal.lines) if (line.unitPricePence.value !== null) expect(capAsks).toMatch(/with no pounds\. Is that £[\d,]+ for/u);
    for (const line of reader.lines) if (line.unitPricePence.value !== null) expect(readerAsks).toMatch(/with no pounds\. Is that £[\d,]+ for/u);
  });
  it("a price said with pounds gets no such question", async () => {
    const text = "Fit new toilet, one hundred and fifty pounds.";
    expect((await extractCaptureFixture(sourceId, text, "q137")).questions.map(item => item.question.value).join("\n")).not.toMatch(/with no pounds/u);
    expect(readSpokenJob(sourceId, text).questions.map(item => item.text).join("\n")).not.toMatch(/with no pounds/u);
  });
});

// The review screen reads this wording to keep a "no" from leaving the pre-filled £ (apps/web bare-amount-answer.ts).
describe("Q137 confirm question wording is fixed", () => {
  it("matches the review screen's reader", async () => {
    const text = "Fit the vanity unit, six hundred. Fit the boiler, twenty four hundred.";
    const asks = (await extractCaptureFixture(sourceId, text, "q137")).questions.map(item => item.question.value);
    expect(asks).toContain("You said “six hundred” with no pounds. Is that £600 for “Fit the vanity unit”?");
    expect(readSpokenJob(sourceId, text).questions.map(item => item.text)).toContain("You said “six hundred” with no pounds. Is that £600 for “Fit the vanity unit”?");
  });
});

describe("SQ-29 review round 2 P1-3: a quoted product name", () => {
  it("the bare-amount question still names its row exactly", async () => {
    const { bareAmountAsk } = await import("@jobguard/core");
    for (const text of ["Fit the “Heritage” vanity unit, six hundred.", "Fit the \"Heritage\" vanity unit, six hundred."]) {
      const proposal = parseCaptureFixture(sourceId, text);
      const asks = proposal.questions.map(item => bareAmountAsk(item.question.value)).filter(Boolean);
      expect(asks, text).toEqual([{ pence: 60000, description: proposal.lines[0]!.description.value }]);
    }
  });
});

it("SQ-33 attaches the question to the bare row even when the explicitly priced row comes first", async () => {
  const proposal = await extractCaptureFixture(sourceId,
    "In the kitchen fit the shelf, £600. In the bathroom fit the shelf, six hundred.", "sq33");
  expect(proposal.lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([
    ["fit the shelf", 60000], ["fit the shelf", 60000],
  ]);
  expect(proposal.questions.filter(q => q.question.value.includes("with no pounds")).map(q => q.lineIndex)).toEqual([1]);
});
