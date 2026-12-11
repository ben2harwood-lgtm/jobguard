import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";
import { extractCaptureFixture } from "../capture.js";

// XM-9 (8 Dec 2026 cross-model stress test): an amount said as an aside (a bundle offer, work done or free, the base rate
// a weekend price is worked from, a figure cut off by an inaudible gap, a part included in another price, or a price
// that changes before the work) is never saved as the price of the work. It only opens the row and asks.
const prices = (text: string) => [parseCaptureFixture("s", text).lines.map(line => line.unitPricePence.value),
  readSpokenJob("s", text).lines.map(line => line.unitPricePence.value)];
const questions = (text: string) => [...parseCaptureFixture("s", text).questions.map(question => question.question.value),
  ...readSpokenJob("s", text).questions.map(question => question.text)];
const asks = (text: string) => questions(text).some(question =>
  /offer for doing more than one|already done|aren't charging for|normal rate|partly inaudible|part of another price|changes before the work|supplier's price/u.test(question));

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
  ] as const)("%s", (_name, text, held) => {
    for (const read of prices(text)) expect(read).not.toContain(held);
    // Every hold asks: a cleared price with no question would be a silent loss.
    expect(asks(text)).toBe(true);
  });

  it("keeps the builder's own fit price after a supplier's item", () => {
    for (const read of prices("Screwfix toilet's a hundred and twenty pounds and fit it for eighty pounds.")) expect(read).not.toContain(12000);
    expect(prices("Screwfix toilet's £120 and fit it for eighty pounds.")[0]).toContain(8000);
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
  ])("%s keeps its price", (_name, text) => {
    expect(asks(text)).toBe(false);
  });

  it("an aside's question never removes another amount's question", () => {
    const text = "Grouting the splashback is already done, that was seventy-five pounds, now tile the floor, fourteen square metres at thirty-eight pounds ninety-nine a metre.";
    expect(readSpokenJob("s", text).questions.some(question => /thirty-eight pounds/u.test(question.text) && /Which work is this price for/u.test(question.text))).toBe(true);
  });

  it("a long note's question stays inside the 500-character cap", async () => {
    const text = `${"Strip out the old bathroom suite and the tiles behind the bath and the boxing round the pipes ".repeat(3)}and the first fix in the loft is already done that was nine hundred and ninety nine thousand nine hundred and ninety nine pounds and ninety nine pence.`;
    expect(questions(text).every(question => question.length <= 500)).toBe(true);
    await expect(extractCaptureFixture("00000000-0000-4000-8000-000000000001", text, "xm-9")).resolves.toBeDefined();
  });
});
