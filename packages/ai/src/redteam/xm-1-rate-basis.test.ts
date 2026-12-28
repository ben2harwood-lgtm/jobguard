import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";
import { extractCaptureFixture } from "../capture.js";

// XM-1 (8 Dec 2026 cross-model stress test): a price whose basis is unsettled is never saved as the line total.
// It only opens the row and asks; no figure is ever worked out.
const prices = (text: string) => ({
  capture: parseCaptureFixture("s", text).lines.map(line => line.unitPricePence.value),
  reader: readSpokenJob("s", text).lines.map(line => line.unitPricePence.value),
});
const questions = (text: string) => [...parseCaptureFixture("s", text).questions.map(question => question.question.value),
  ...readSpokenJob("s", text).questions.map(question => question.text)];

describe("XM-1 a price whose basis is unsettled stays open", () => {
  it.each([
    ["a count after the price", "Fit the handles, twelve pounds, there's twenty two of them, and hang the kitchen door for eighty five quid.", 1200, 8500],
    ["about a count after the price", "Replacing the faulty switches, forty pounds, there are about eight. Gas hob safety test fifteen pounds.", 4000, 1500],
    ["a weekend multiplier in the next sentence", "Bathroom splashback retile is one hundred and eighty pounds. Weekend rate is double and they've said Saturday, so work that out. Extractor fan fit forty-five pounds.", 18000, 4500],
    ["double on a Sunday", "Install the shower three hundred and ten pounds on a weekday, double on a Sunday, customer's saying Sunday probably.", 31000, null],
    ["an hourly rate after a call-out", "Emergency call-out is ninety pounds which includes the first hour, then forty five an hour after that, I was there three hours, plus replacing the stopcock, sixty five pounds.", 9000, 6500],
  ] as const)("%s", (_name, text, held, kept) => {
    for (const read of Object.values(prices(text))) {
      expect(read).not.toContain(held);
      if (kept !== null) expect(read.filter(value => value !== null).every(value => value === kept)).toBe(true);
    }
    // SQ-ST-09 asks a count with a price "each or for all" itself; either question settles the basis.
    expect(questions(text).some(question => /for each one or for all|each or for all|different rate|hourly rate follows/u.test(question))).toBe(true);
  });

  it.each([
    ["a whole price restated", "Bathroom: remove old suite, one hundred and fifty pounds; fit new suite, five hundred and twenty pounds; that's six hundred and seventy pounds for the bathroom."],
    ["a price for each", "Fit the handles, twelve pounds each, there's twenty two of them."],
    ["a day rate", "Labour is two hundred pounds a day, there's two of us."],
    ["a count of hours, not items", "Paint the hall, three hundred pounds, there's two days in it."],
    ["a measured job priced whole", "Fascias and soffits, 12 metres, two hundred and ten pounds."],
    // #1351 pre-review A, P2-1: a number after "there's" that is not a count of the priced items.
    ["two of us", "Paint the hall, £300, there's two of us."],
    ["two coats", "Paint the hall, £300, there's two coats."],
    ["years of warranty", "Fit new boiler £2,400, there's ten years warranty."],
    ["others already there", "Fit new radiator £310, there's three of them in the house already, just this one."],
    ["steps up to the room", "Fit new toilet £150, and there's six steps up to the bathroom."],
    // #1351 pre-review B P2s.
    ["double check", "Fit new toilet £150, I'll double check it on Sunday."],
    ["twice as how often", "Fit new toilet £150, I'll pop back twice at the weekend."],
    ["a weekday settled", "Fit new toilet £150, Sunday rate is double but we're doing it Tuesday."],
    ["midweek", "Plastering the back bedroom four hundred and fifty pounds. Weekend rate is double, but I'm doing it midweek."],
    ["a weekend rate only if asked", "Replace the basin tap upstairs, ninety pounds. Same again for the cloakroom but if they want Saturday the weekend rate is double."],
    ["minutes of driving", "Fit new toilet £150, there's twenty two minutes drive."],
  ])("%s keeps its price", (_name, text) => {
    // SQ-ST-09 Codex P2-7: the each-or-all question's own wording counts too.
    expect(questions(text).some(question => /for each one or for all|different rate|hourly rate follows|each or for (?:all|both)/u.test(question))).toBe(false);
  });

  // SQ-ST-09 Codex P2-7: the capture reader keeps the one radiator's price.
  it("keeps £310 for the one radiator", () => {
    expect(parseCaptureFixture("s", "Fit new radiator £310, there's three of them in the house already, just this one.").lines
      .map(line => line.unitPricePence.value)).toEqual([31000]);
  });
});

describe("XM-1 questions stay inside the 500-character cap (#1351 pre-review A, P1-1)", () => {
  const work = "Strip and repaint the long back bedroom wall that has damp patches around the old window frame and the skirting which needs a good sand down first";
  const money = "nine hundred and ninety nine thousand nine hundred and ninety nine pounds and ninety nine pence";
  it.each([
    [`${work} ${money}, double on a Sunday and the customer says Sunday is probably the only day they can do because of work and the kids.`],
    [`${work} ${money}, that's for the call-out which includes the first hour, then forty five an hour after that until it's done properly`],
    [`${work} nineteen thousand nine hundred and ninety-nine pounds and ninety-nine pence, double on a Sunday and the customer says Sunday is probably the only day they can do it because of work.`],
    [`${work} ${money}, there's twenty two of them, and that is all for the back bedroom wall and nothing else at all for now.`],
  ])("%s", async text => {
    const asked = questions(text);
    expect(asked.every(question => question.length <= 500)).toBe(true);
    await expect(extractCaptureFixture("00000000-0000-4000-8000-000000000001", text, "xm-1")).resolves.toBeDefined();
  });
  it("opens only the price after a multiplier said before it", () => {
    for (const read of Object.values(prices("Sunday work is double, fit new toilet £150 and fit outside light £120."))) expect(read).toContain(12000);
  });
});
