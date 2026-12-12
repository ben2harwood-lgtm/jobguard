import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// #1355 desktop review (after merge): XM-4's unchosen-option holds. Each reader is checked on its own: every option's
// price is open, the other work keeps its exact price, and the reader asks its own question.
const capture = (text: string) => {
  const record = parseCaptureFixture("s", text);
  return { prices: record.lines.map(line => line.unitPricePence.value), questions: record.questions.map(question => question.question.value) };
};
const reader = (text: string) => {
  const job = readSpokenJob("s", text);
  return { prices: job.lines.map(line => line.unitPricePence.value), questions: job.questions.map(question => question.text) };
};
const optionAsk = /one of the options/u;

describe("XM-4 follow-up: unchosen options", () => {
  it.each([
    ["options priced in separate sentences", "Either gas hob or induction, they'll pick. Fit a gas hob for £110. Fit an induction hob for £175. Fit the door £60.", [null, null, 6000]],
    ["options priced on new lines", "Either gas hob or induction, they'll pick.\nFit a gas hob for £110\nFit an induction hob for £175\nFit the door £60", [null, null, 6000]],
    // #1399 desktop review P1-1 to P1-4 and P2-5.
    ["punctuated new lines", "Either gas hob or induction, they'll pick.\nFit a gas hob for £110.\nFit an induction hob for £175.\nFit the door £60.", [null, null, 6000]],
    ["a size in words in the choice", "Either gas hob or thirteen amp induction, they'll pick. Fit a gas hob for £110, fit an induction hob for £175. Fit the door £60.", [null, null, 6000]],
    ["an option that is a filler word", "Either new or reclaimed, they'll pick. Fit a new door for £180, fit a reclaimed door for £90. Paint the gate £60.", [null, null, 6000]],
    ["an option named after its price", "Either oak or pine, they'll pick. Fit the door for £110 in oak, fit a lock for £40.", [null, 4000]],
    ["a word both options share", "Either a gas hob or an induction hob, they'll pick. Fit the gas hob for £110. Fit the induction hob for £175. Fit the gas boiler for £900.", [null, null, 90000]],
    ["a teen number as the other option", "Fit a curtain pole for twelve pounds or eighteen with the bracket kit, she'll choose. Fit the door £60.", [null, 6000]],
  ] as const)("%s", (_name, text, expected) => {
    for (const read of [capture(text), reader(text)]) expect(read.prices).toEqual(expected);
    expect(capture(text).questions.some(question => optionAsk.test(question))).toBe(true);
    // Reader A already leaves "twelve pounds or eighteen" open on v2/main with its own price question; it still asks.
    expect(reader(text).questions.some(question => optionAsk.test(question) || /twelve pounds|£110|£175/u.test(question))).toBe(true);
  });

  it.each(["thirteen", "fourteen", "sixteen", "seventeen", "nineteen"])("a curtain pole for twelve pounds or %s stays open", word => {
    for (const read of [capture(`Fit a curtain pole for twelve pounds or ${word} with the bracket kit, she'll choose.`), reader(`Fit a curtain pole for twelve pounds or ${word} with the bracket kit, she'll choose.`)])
      expect(read.prices).toEqual([null]);
  });

  it("prices that name neither option keep their price", () => {
    const text = "Either black or white, they'll pick. Paint the door for £60, fit a lock for £40.";
    for (const read of [capture(text), reader(text)]) {
      expect(read.prices).toEqual([6000, 4000]);
      expect(read.questions.some(question => optionAsk.test(question))).toBe(false);
    }
  });
});
