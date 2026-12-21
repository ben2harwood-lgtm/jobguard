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
const countOpened = new Set<string>(["a fractional size said with for", "a quantity said with for"]);

describe("XM-4 follow-up: unchosen options", () => {
  it.each([
    ["options priced in separate sentences", "Either gas hob or induction, they'll pick. Fit a gas hob for £110. Fit an induction hob for £175. Fit the door £60.", [null, null, 6000]],
    ["options priced on new lines", "Either gas hob or induction, they'll pick.\nFit a gas hob for £110\nFit an induction hob for £175\nFit the door £60", [null, null, 6000]],
    // #1399 desktop review P1-1 to P1-4 and P2-5.
    ["punctuated new lines", "Either gas hob or induction, they'll pick.\nFit a gas hob for £110.\nFit an induction hob for £175.\nFit the door £60.", [null, null, 6000]],
    ["a size in words in the choice", "Either gas hob or thirteen amp induction, they'll pick. Fit a gas hob for £110, fit an induction hob for £175. Fit the door £60.", [null, null, 6000]],
    ["an option that is a filler word", "Either new or reclaimed, they'll pick. Fit a new door for £180, fit a reclaimed door for £90. Paint the gate £60.", [null, null, 6000]],
    // Round 6 (conservative): the lock shares the oak sentence's lead, so it is asked about too (never kept wrong).
    ["an option named after its price", "Either oak or pine, they'll pick. Fit the door for £110 in oak, fit a lock for £40.", [null, null]],
    // Round 5 (conservative): a later price whose clause shares any option word is asked about too ("the gas boiler"),
    // never kept wrong.
    ["a word both options share", "Either a gas hob or an induction hob, they'll pick. Fit the gas hob for £110. Fit the induction hob for £175. Fit the gas boiler for £900.", [null, null, null]],
    ["a teen number as the other option", "Fit a curtain pole for twelve pounds or eighteen with the bracket kit, she'll choose. Fit the door £60.", [null, 6000]],
    // #1399 desktop round 2 P1-1 to P1-4, P2-5 to P2-7.
    ["a modifier that tells the options apart", "Either a new door or a reclaimed door, they'll pick. Fit a new door for £180, fit a reclaimed door for £90.", [null, null]],
    ["prices introduced with that's", "Either oak or pine, they'll pick. Fit the oak door, that's £110, fit the pine door, that's £90.", [null, null]],
    ["a quantity with its noun before the or", "Fit a curtain pole for £30 with sixteen rings or forty with the bracket kit, she'll choose.", [null]],
    ["an abbreviated rating in the choice", "Either gas hob or 13A induction, they'll pick. Fit a gas hob for £110, fit an induction hob for £175.", [null, null]],
    // Round 7 (conservative): the first two prices after an open choice are always held, so the lock is asked about too.
    ["other work between the options", "Either oak or pine, they'll pick. Fit the oak door for £110. Fit a lock for £40 and fit the pine door for £90.", [null, null, null]],
    ["part of an option's name on other work", "Either gas hob or induction, they'll pick. Fit a gas hob for £110. Fit an induction hob for £175. Fit the gas boiler for £900.", [null, null, null]],
    ["bare digit prices", "Either oak or pine, they'll pick. Fit the oak door for 110. Fit the pine door for 90.", [null, null]],
    // #1399 desktop round 3 P1-2 to P1-4, P1-6 and P1-7.
    ["an option said without its shared word", "Either oak flooring or pine flooring, they'll pick. Lay the oak for £110, lay the pine for £90.", [null, null]],
    ["an option inside the other", "Either laminate or laminate with underlay, they'll pick. Lay laminate for £110, lay laminate with underlay for £175.", [null, null]],
    ["a teen quantity with its noun in the choice", "Either a pendant or sixteen downlights, they'll pick. Fit the pendant for £110, fit the downlights for £175.", [null, null]],
    ["prices introduced with that'll be", "Either oak or pine, they'll pick. Fit the oak door, that'll be £110, fit the pine door, that'll be £90.", [null, null]],
    // #1399 desktop round 4 P1-1 to P1-5.
    ["a qualified teen quantity in the choice", "Either a pendant or sixteen LED downlights, they'll pick. Fit the pendant for £110, fit the downlights for £175.", [null, null]],
    ["plural option names priced singular", "Either oak doors or pine doors, they'll pick. Fit the oak door for £110, fit the pine door for £90.", [null, null]],
    ["prices introduced with that'll cost", "Either oak or pine, they'll pick. Fit the oak door, that'll cost £110, fit the pine door, that'll cost £90.", [null, null]],
    ["a short name in capitals", "Either a TV or a projector, they'll pick. Fit the TV for £110, fit the projector for £90.", [null, null]],
    ["a hyphenated size before the or", "Fit a shelf for £30 with sixteen-inch brackets or forty with longer brackets, she'll choose.", [null]],
    // #1399 desktop round 5 P1-1 to P1-6 (conservative: any option word in the price's clause holds it).
    ["prices introduced with it comes in at", "Either oak or pine, they'll pick. Fit the oak door, it comes in at £110, fit the pine door, it comes in at £90.", [null, null]],
    ["plural names ending in es", "Either white switches or black switches, they'll pick. Fit the white switch for £110, fit the black switch for £90.", [null, null]],
    ["a short name in lower case", "Either a tv or a projector, they'll pick. Fit the tv for £110, fit the projector for £90.", [null, null]],
    ["options named as options", "Either a gas hob or an induction hob, they'll pick. Fit the gas option for £110, fit the induction option for £175.", [null, null]],
    ["a place after the options", "Either oak or pine in the hall, they'll pick. Fit the oak door for £110, fit the pine door for £90. Fit a lock in the hall for £40.", [null, null, null]],
    ["a hyphenated modifier on a quantity", "Either a pendant or sixteen fire-rated LED downlights, they'll pick. Fit the pendant for £110, fit the downlights for £175.", [null, null]],
    ["a pack of a number before the or", "Fit a curtain pole for £30 with a pack of sixteen, or forty with the bracket kit, she'll choose.", [null]],
    // #1399 desktop round 9 P1-1 and P1-2.
    ["a quantity range in the choice", "Either chrome or brass for sixteen to eighteen handles, they'll pick. Fit the chrome handles for £160, fit the brass handles for £200.", [null, null]],
    ["an option named by its order after other work", "Either gas or induction, they'll pick. Fit a lock for 40, fit the first hob for £110, fit the second hob for £175.", [null, null, null]],
    // #1399 desktop round 8 P1-1, P1-3 and P1-4.
    ["a quantity with its noun in the choice", "Either chrome or brass for sixteen handles, they'll pick. Fit the chrome handles for £160, fit the brass handles for £200.", [null, null]],
    ["rating-only options", "Either 13A or 32A, they'll pick. Fit the 13A socket for £110. Fit the 32A socket for £175.", [null, null]],
    ["a fractional size said with for", "Fit a shelf, £30 for sixteen-and-a-half-inch brackets or forty with longer brackets, she'll choose.", [null]],
    // #1399 desktop round 7 P1-1 to P1-5.
    ["alternatives said as coats", "Paint the fence with one coat for £100; or two coats for £180. They'll choose.", [null, null, null]],
    ["a quantity said with for", "Fit a curtain pole, £30 for sixteen rings or forty with the bracket kit, she'll choose.", [null]],
    ["options said as work", "Either tiling or skimming, they'll pick. Tile the walls for £300, skim the walls for £200.", [null, null]],
    ["a customer-supplied option", "Either oak or customer-supplied pine, they'll pick. Fit the oak door for £110, fit the pine door for £90.", [null, null]],
    ["options named by their order", "Either gas or induction, they'll pick. Fit the first hob for £110, fit the second hob for £175.", [null, null]],
    // #1399 desktop round 6 P1-1 to P1-4 and P2-5 (conservative: every word of each option, the whole lead, positions).
    ["a material after the option", "Either a worktop in granite or a worktop in quartz, they'll pick. Fit the granite for £850, fit the quartz for £650.", [null, null]],
    ["options named by position", "Either oak or pine, they'll pick. Fit the first option for £110, fit the second option for £90.", [null, null]],
    ["an option said before a comma", "Either oak or pine, they'll pick. For oak, fit the door for £110, fit the pine door for £90.", [null, null, null]],
    ["a fractional size before the or", "Fit a shelf for £30 with sixteen-and-a-half-inch brackets or forty with longer brackets, she'll choose.", [null]],
    ["a pack of a digit before the or", "Fit a curtain pole for £30 with a pack of 16, or forty with the bracket kit, she'll choose.", [null]],
    ["a word that only starts like an option", "Either a stud wall or a block wall, they'll pick. Build the stud wall for £400. Build the block wall for £600. Fit a lock in the study for £40.", [null, null, 4000]],
    ["a priced item before the choice", "Fit a lock for £40; either oak or pine, they'll pick. Fit the oak door for £110, fit the pine door for £90.", [4000, null, null, null]],
  ] as const)("%s", (_name, text, expected) => {
    for (const read of [capture(text), reader(text)]) expect(read.prices).toEqual(expected);
    // Reader A leaves bare-digit prices open on v2/main with its own "Confirm price" question; Reader B asks the option one.
    // After SQ-ST-09 (#1311) landed, its count questions open "£30 for sixteen rings" first in both readers; the row stays
    // open and its amount is still asked about below, so these two cases need no option question.
    if (!countOpened.has(_name))
      expect([capture(text), reader(text)].some(read => read.questions.some(question => optionAsk.test(question)))).toBe(true);
    // Round 2 P3-8: every held amount is asked about in each reader, on its own (the option question, or where that reader
    // already opens the row on v2/main, its own question quoting the amount).
    const held = [...text.matchAll(/£\d+|(?<=for )\d+(?=\.)|twelve pounds/gu)].map(match => match[0])
      .filter(said => !expected.includes(Number(said.replace(/\D/gu, "")) * 100 as never));
    for (const read of [capture(text), reader(text)])
      // Round 6 P3-6: each amount has its own question (one quoting both amounts never stands for two).
      for (const said of held) expect(read.questions.some(question => question.includes(`${said} is one of the options`)
        || question.includes(said) && !held.some(other => other !== said && question.includes(other))), said).toBe(true);
  });

  it.each(["thirteen", "fourteen", "sixteen", "seventeen", "nineteen"])("a curtain pole for twelve pounds or %s stays open", word => {
    for (const read of [capture(`Fit a curtain pole for twelve pounds or ${word} with the bracket kit, she'll choose.`), reader(`Fit a curtain pole for twelve pounds or ${word} with the bracket kit, she'll choose.`)])
      expect(read.prices).toEqual([null]);
    for (const read of [capture(`Fit a curtain pole for twelve pounds or ${word} with the bracket kit, she'll choose.`), reader(`Fit a curtain pole for twelve pounds or ${word} with the bracket kit, she'll choose.`)])
      expect(read.questions.some(question => question.includes("twelve pounds"))).toBe(true);
  });

  // Round 7 (conservative): the first two prices after an open choice are asked about even when they name neither option;
  // a third that names neither keeps its price.
  it("prices after an open choice are asked about; later unrelated work keeps its price", () => {
    const text = "Either black or white, they'll pick. Paint the door for £60, fit a lock for £40. Fit the gate latch for £25.";
    for (const read of [capture(text), reader(text)]) {
      expect(read.prices).toEqual([null, null, 2500]);
      expect(read.questions.some(question => optionAsk.test(question))).toBe(true);
    }
  });
  // #1399 desktop round 3 P1-7: Reader B places the bare "40" itself; the lock keeps it and both doors are held.
  it("a bare figure before the choice keeps its own price", () => {
    const text = "Fit a lock for 40; either oak or pine, they'll pick. Fit the oak door for £110, fit the pine door for £90.";
    expect(reader(text).prices.filter(price => price !== null)).toEqual([4000]);
    expect(capture(text).prices.filter(price => price !== null)).toEqual([]);
  });
});
