import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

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
    expect(questions(text).some(question => /for each one or for all|different rate|hourly rate follows/u.test(question))).toBe(true);
  });

  it.each([
    ["a whole price restated", "Bathroom: remove old suite, one hundred and fifty pounds; fit new suite, five hundred and twenty pounds; that's six hundred and seventy pounds for the bathroom."],
    ["a price for each", "Fit the handles, twelve pounds each, there's twenty two of them."],
    ["a day rate", "Labour is two hundred pounds a day, there's two of us."],
    ["a count of hours, not items", "Paint the hall, three hundred pounds, there's two days in it."],
    ["a measured job priced whole", "Fascias and soffits, 12 metres, two hundred and ten pounds."],
  ])("%s keeps its price", (_name, text) => {
    expect(questions(text).some(question => /for each one or for all|different rate|hourly rate follows/u.test(question))).toBe(false);
  });
});
