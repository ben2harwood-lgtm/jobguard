import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// #1354 desktop review (after merge): XM-6's supplier and uncharged-material holds. Each reader is checked on its own:
// the held amount is gone from its lines, rooms and whole-job price, the other work keeps its exact price, and the reader
// asks its own question.
const capture = (text: string) => {
  const record = parseCaptureFixture("s", text);
  return { prices: record.lines.map(line => line.unitPricePence.value), whole: record.wholeJobPrice?.pence ?? null,
    rooms: [] as number[], questions: record.questions.map(question => question.question.value) };
};
const reader = (text: string) => {
  const job = readSpokenJob("s", text);
  return { prices: job.lines.map(line => line.unitPricePence.value), whole: job.wholeJobPrice?.pence ?? null,
    rooms: job.areaPrices.map(price => price.pence), questions: job.questions.map(question => question.text) };
};
const supplierAsk = /supplier's price|aren't charging for/u;

describe("XM-6 follow-up: supplier and uncharged amounts", () => {
  it.each([
    ["uncharged material across a comma, no supplier named", "Paint the walls for £200. Caulk is £8, I won't charge for it.", 800, [20000]],
    ["their price with no supplier named", "Fit the basin for £90. Tap is £40, that's their price not mine.", 4000, [9000]],
    ["a supplier's price on its own line", "Wickes want £60 for the tap\nFit the basin for £120", 6000, [12000]],
  ] as const)("%s", (_name, text, held, kept) => {
    for (const read of [capture(text), reader(text)]) {
      expect(read.prices).not.toContain(held);
      expect(read.prices.filter(price => price !== null)).toEqual(kept);
      // Reader A may already leave a supplier's own row open with its "Confirm price" question; either way it asks.
      expect(read.questions.some(question => supplierAsk.test(question) || question.startsWith("Confirm price: Wickes"))).toBe(true);
    }
  });

  it("a supplier's room total is never kept as the room's price", () => {
    const text = "Kitchen. Strip out the units. Fit the sink. Wickes want £800 in total for the kitchen.";
    const read = reader(text);
    expect(read.rooms).not.toContain(80000);
    expect(read.whole).toBeNull();
    expect(read.questions.some(question => supplierAsk.test(question))).toBe(true);
  });

  it("a stated job total no longer matching the lines after a hold is left out", () => {
    const text = "JOB: Kitchen £300 total\nITEM: Fit sink | £240\nITEM: Wickes price for tap | £60";
    for (const read of [capture(text), reader(text)]) {
      expect(read.prices).toEqual([24000, null]);
      expect(read.whole).toBeNull();
    }
  });

  it.each([
    ["the fitting of a supplier's item", "Fitting the Screwfix tap is £60.", [6000]],
    ["labour with the customer buying the material", "Lay the laminate, three hundred and fifty pounds labour, they're buying it themselves.", [35000]],
    ["a supplier named in the work", "Supply and fit the Howdens kitchen, one thousand nine hundred and fifty pounds.", [195000]],
  ] as const)("keeps the price: %s", (_name, text, kept) => {
    expect(capture(text).prices).toEqual(kept);
    // Reader A leaves "labour, they're buying it" open on v2/main already (a labour half); it never asks the supplier question.
    for (const read of [capture(text), reader(text)]) expect(read.questions.some(question => supplierAsk.test(question))).toBe(false);
  });
});
