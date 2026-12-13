import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";
import { extractCaptureFixture } from "../capture.js";
import { asidePriceHolds, isAsidePriceHeld } from "../aside-price-holds.js";
import { amountAccounting } from "./amount-accounting.js";

// XM-9 (8 Dec 2026 cross-model stress test): an amount said as an aside (a bundle offer, work done or free, the base rate
// a weekend price is worked from, a figure cut off by an inaudible gap, a part included in another price, or a price
// that changes before the work) is never saved as the price of the work. It only opens the row and asks.
// Desktop review P2-9: each reader is checked on its own (prices, rooms, whole-job total and its own question).
const readers = (text: string) => {
  const capture = parseCaptureFixture("s", text), reader = readSpokenJob("s", text);
  return [
    { name: "capture", prices: capture.lines.map(line => line.unitPricePence.value), rooms: [] as number[],
      whole: capture.wholeJobPrice?.pence ?? null, questions: capture.questions.map(question => question.question.value) },
    { name: "reader", prices: reader.lines.map(line => line.unitPricePence.value), rooms: reader.areaPrices.map(price => price.pence),
      whole: reader.wholeJobPrice?.pence ?? null, questions: reader.questions.map(question => question.text) },
  ];
};
const xm9Ask = /offer for doing more than one|already done|aren't charging for|normal rate|partly inaudible|part of another price|changes before the work|supplier's price/u;
// A row an earlier check already opened carries that check's own question about it.
const openAsk = /Confirm price|Which work is this price for|confirm what the stated amount includes|Add a price to each line/u;
const prices = (text: string) => readers(text).map(read => read.prices);
const asksAny = (text: string) => readers(text).some(read => read.questions.some(question => xm9Ask.test(question)));

describe("XM-9 an amount said as an aside is never the work's price", () => {
  it.each([
    ["a bundle offer", "Fit the new deadlock, one hundred and ten pounds. If they take a second one as well I'll do both for one ninety. Letterbox forty pounds.", 11000],
    ["work already done", "I've put the first fix in already, that was three hundred and sixty pounds, so second fix is two hundred and ninety-five pounds.", 36000],
    ["work done earlier for free", "Fixed the shed door earlier, ten pounds, on the house. Hang three shelves at twelve pounds ninety-five each.", 1000],
    ["work that is done", "Hedge cut is done, forty pounds. New fence posts, nine pounds ninety-nine each, eleven posts.", 4000],
    ["the base rate for a weekend price", "Weekend call-out rate is double the weekday, which is ninety pounds. Fix the stopcock Sunday.", 9000],
    ["a figure cut by an inaudible gap", "new cooker circuit three hundred and [inaudible] five pounds and six downlights at twenty eight pounds each", 500],
    ["a part included in another price", "Replacing the boiler, one thousand eight hundred pounds fitted. I've done the maths on the flue, two metres at forty a metre, eighty pounds, but the flue's included in the boiler price.", 8000],
    ["an early bird price", "Painting the landing ceiling, two hundred and sixty pounds, that's the early bird price until the end of March, after that it goes up to three hundred.", 26000],
    ["a supplier's item with 's", "Bathroom: Screwfix toilet's a hundred and twenty pounds, I'll fit it for eighty pounds labour only.", 12000],
    // Desktop review #1369 P1-1 to P1-3, P2-4, P2-6.
    ["a decimal price said free", "Fit the latch for £12.50, free of charge. Paint the gate £60.", 1250],
    ["a figure cut after thousand", "Fit a new boiler for two thousand [inaudible] fifty pounds.", 5000],
    ["work done, said the other way round", "I've already done the first fix, that's two thousand one hundred pounds gone. Second fix is nine hundred pounds.", 210000],
    ["work done last week for a price", "Fixed the tap last week for twenty-five quid. Paint the hall £100.", 2500],
    ["the price nearest a bundle offer", "Fit the letterbox £40, fit the deadlock £110. If they take a second lock I'll do both for £190.", 11000],
    ["a bare figure said free", "Fit a door for 300, free of charge. Paint the gate £60.", 30000],
    // Desktop Codex round 3 (7642580862) P1-1 to P1-4.
    ["work done, said item first", "Isolation valve already done, that's sixteen pounds. Paint the gate £60.", 1600],
    ["work just fixed, then its price", "Just fixed the tap, £16. Paint the gate £60.", 1600],
    ["the offer's own bundle price", "Fit the deadlock £110. If they want a second lock, fit both for £190.", 19000],
    ["the price before an offer split at a comma", "Fit the deadlock £110. If they want a second lock, fit both for £190.", 11000],
    ["a figure cut after thousand with 'and'", "Fit a new boiler for two thousand [inaudible] and fifty pounds.", 5000],
    ["free of charge after 'that's'", "Fit the latch for £12.50, that's free of charge. Paint the gate £60.", 1250],
  ] as const)("%s", (_name, text, held) => {
    for (const read of readers(text)) {
      expect(read.prices, read.name).not.toContain(held);
      expect(read.rooms, read.name).not.toContain(held);
      expect(read.whole, read.name).not.toBe(held);
      // Every hold asks in each reader: a cleared price with no question would be a silent loss.
      expect(read.questions.some(question => xm9Ask.test(question) || openAsk.test(question)), `${read.name} asks`).toBe(true);
    }
    expect(asksAny(text)).toBe(true);
  });

  // Each reader keeps the other work's exact price beside the held amount.
  it.each([
    ["Fit the latch for £12.50, free of charge. Paint the gate £60.", [6000]],
    ["Fit the latch for £12.50, that's free of charge. Paint the gate £60.", [6000]],
    ["Isolation valve already done, that's sixteen pounds. Paint the gate £60.", [6000]],
    ["Just fixed the tap, £16. Paint the gate £60.", [6000]],
    // Round 3 P2-5: a price before another amount keeps its own price.
    ["Fit the letterbox £40, fit the deadlock £110, that's the early bird price.", [4000]],
    ["Fit the new boiler, I've just had a look, £2,400.", [240000]],
    ["I've already done the first fix, that's two thousand one hundred pounds gone. Second fix is nine hundred pounds.", [90000]],
    ["Fixed the tap last week for twenty-five quid. Paint the hall £100.", [10000]],
    ["Fit the letterbox £40, fit the deadlock £110. If they take a second lock I'll do both for £190.", [4000]],
    ["Fit a door for 300, free of charge. Paint the gate £60.", [6000]],
  ] as const)("keeps the other work's price: %s", (text, kept) => {
    for (const read of readers(text)) expect(read.prices.filter(price => price !== null), read.name).toEqual(kept);
  });

  it("a room total from a held amount is held in the reader (P2-7)", () => {
    const text = "In the bathroom tile the floor. Bathroom all in £500, that's the early bird price.";
    for (const read of readers(text)) {
      expect(read.rooms, read.name).not.toContain(50000);
      expect(read.whole, read.name).not.toBe(50000);
      expect(read.prices, read.name).not.toContain(50000);
    }
    const holds = asidePriceHolds(text, () => [{ text: "£500", index: 48, pence: 50000 }]);
    expect(isAsidePriceHeld(holds, 50000, { kind: "extracted", span: { start: 48, end: 52 } })).toBe(holds[0]);
    expect(isAsidePriceHeld(holds, 40000, { kind: "extracted", span: { start: 48, end: 52 } })).toBeUndefined();
  });

  // Round 3 P2-8: a valid structured record whose JOB total no longer matches after a hold; the total is dropped and asked,
  // and every amount is accounted for in each reader.
  it("a JOB total that no longer matches the lines after a hold is dropped and asked (P2-8)", () => {
    const text = "JOB: Kitchen £350 total\nITEM: Fit door | £300 | NOTE: early bird price\nITEM: Fit latch | £50";
    for (const output of [parseCaptureFixture("s", text), readSpokenJob("s", text)]) {
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual([null, 5000]);
      expect(output.wholeJobPrice ?? null).toBeNull();
      expect(amountAccounting(output, text).issues).toEqual([]);
    }
    for (const read of readers(text)) expect(read.questions.some(question => question.includes("£350")), read.name).toBe(true);
  });

  it("keeps the builder's own fit price after a supplier's item", () => {
    for (const read of prices("Screwfix toilet's a hundred and twenty pounds and fit it for eighty pounds.")) expect(read).not.toContain(12000);
    for (const read of readers("Screwfix toilet's £120 and fit it for eighty pounds.")) expect(read.prices, read.name).toEqual([null, 8000]);
    // P2-5: the builder's own price for work on a supplier's item.
    for (const read of readers("Replace the Screwfix tap's cartridge for £60.")) expect(read.prices, read.name).toEqual([6000]);
  });

  it("a repeated offer cue stays fast", () => {
    const text = "Fit the door, forty pounds " + "£5 if we ".repeat(5_500);
    for (const read of [(t: string) => parseCaptureFixture("s", t), (t: string) => readSpokenJob("s", t)]) {
      const start = performance.now(); read(text); expect(performance.now() - start).toBeLessThan(1_500);
    }
  }, 30_000);

  it("keeps the firm prices beside an aside", () => {
    for (const read of prices("Fit the new deadlock, one hundred and ten pounds. If they take a second one as well I'll do both for one ninety. Letterbox forty pounds.")) expect(read).toContain(4000);
    // The context reader leaves the boiler row open on base too; the saved quote keeps it.
    expect(prices("Replacing the boiler, one thousand eight hundred pounds fitted. I've done the maths on the flue, two metres at forty a metre, eighty pounds, but the flue's included in the boiler price.")[0]).toContain(180000);
  });

  it.each([
    ["a price that includes something", "This time the front door, supply and fit, nine hundred and fifty pounds, and the letterplate is included in that."],
    ["a price that includes something, said bare", "Kitchen tap ninety pounds, and the washers are included in the price."],
    ["material the customer already has", "Flat pack chest of drawers, she's got it already, forty quid to build."],
    ["a whole amount after an inaudible gap", "then replace the consumer unit [inaudible] eight hundred and fifty pounds, and three smoke alarms at forty five pounds each"],
    ["first fix as work to do", "First fix electrics in the extension, eight hundred and fifty pounds."],
    ["first fix done, then a new price", "I've already done the first fix, second fix is £900."],
  ])("%s keeps its price", (_name, text) => {
    expect(asksAny(text)).toBe(false);
  });

  it("an aside's question never removes another amount's question", () => {
    const text = "Grouting the splashback is already done, that was seventy-five pounds, now tile the floor, fourteen square metres at thirty-eight pounds ninety-nine a metre.";
    expect(readSpokenJob("s", text).questions.some(question => /thirty-eight pounds/u.test(question.text) && /Which work is this price for/u.test(question.text))).toBe(true);
  });

  it("a long note's question stays inside the 500-character cap", async () => {
    const text = `${"Strip out the old bathroom suite and the tiles behind the bath and the boxing round the pipes ".repeat(3)}and the first fix in the loft is already done that was nine hundred and ninety nine thousand nine hundred and ninety nine pounds and ninety nine pence.`;
    for (const read of readers(text)) expect(read.questions.every(question => question.length <= 500), read.name).toBe(true);
    await expect(extractCaptureFixture("00000000-0000-4000-8000-000000000001", text, "xm-9")).resolves.toBeDefined();
  });
});
