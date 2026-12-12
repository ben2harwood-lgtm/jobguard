import { describe, expect, it } from "vitest";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";
import { amountAccounting } from "./amount-accounting.js";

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
  // #1398 desktop round 2 P1-3: an unrelated bare figure never releases the option prices in either reader.
  it("a bare figure beside the options keeps them held", () => {
    const text = "Either gas hob or induction, they'll pick. Fit the gas hob for £110, fit the induction hob for £175 and fit the hood for 95.";
    for (const read of [capture(text), reader(text)]) {
      expect(read.prices.slice(0, 2)).toEqual([null, null]);
      expect(read.questions.filter(question => /one of the options/u.test(question))).toHaveLength(2);
    }
  });

  it.each([
    ["uncharged material across a comma, no supplier named", "Paint the walls for £200. Caulk is £8, I won't charge for it.", 800, [20000]],
    ["their price with no supplier named", "Fit the basin for £90. Tap is £40, that's their price not mine.", 4000, [9000]],
    ["a supplier's price on its own line", "Wickes want £60 for the tap\nFit the basin for £120", 6000, [12000]],
    // #1398 desktop review P1-1, P1-2, P2-3.
    ["the cost of a supplier's item being fitted", "Fit the basin for £90. Fit the Wickes tap which costs £60.", 6000, [9000]],
    ["uncharged material with pence", "Paint the walls for £200. Caulk is £8.50, I won't charge for it.", 850, [20000]],
    ["their price on the next line", "Fit the basin for £90\nTap is £40, that's their price not mine.", 4000, [9000]],
    // #1398 desktop round 2 P1-1, P1-2.
    ["a waiver naming the priced material", "Paint the walls for £200. Caulk is £8 but I won't charge for the caulk.", 800, [20000]],
    ["the builder's cost of a supplier's item", "Fit the basin for £90. Fit the Wickes tap at a cost to me of £60.", 6000, [9000]],
    ["the builder's cost with 'costing me'", "Fit the basin for £90. Fit the Wickes tap costing me £60.", 6000, [9000]],
  ] as const)("%s", (_name, text, held, kept) => {
    for (const read of [capture(text), reader(text)]) {
      expect(read.prices).not.toContain(held);
      expect(read.prices.filter(price => price !== null)).toEqual(kept);
      // Reader A may already leave a supplier's own row open with its "Confirm price" question; either way it asks.
      expect(read.questions.some(question => supplierAsk.test(question) || question.startsWith("Confirm price: Wickes") || question.startsWith("Confirm price: Caulk is £8 but"))).toBe(true);
    }
  });

  it("a supplier's room total is never kept as the room's price", () => {
    const text = "Kitchen. Strip out the units. Fit the sink. Wickes want £800 in total for the kitchen.";
    const read = reader(text);
    expect(read.rooms).not.toContain(80000);
    expect(read.whole).toBeNull();
    expect(read.questions.some(question => supplierAsk.test(question))).toBe(true);
  });

  // #1398 desktop review P2-6, P2-8, P3-9: a held total (said with or without £, for a room or the whole job) is never kept,
  // and each reader asks about it (Reader A no longer says "add a price to each line").
  it.each([
    ["a supplier's room total said as a bare number", "Kitchen. Strip out the units. Fit the sink. Wickes want 800 in total for the kitchen.", supplierAsk],
    ["a supplier's room total", "Kitchen. Strip out the units. Fit the sink. Wickes want £800 in total for the kitchen.", supplierAsk],
    ["a supplier's whole-job total", "Strip out the units and fit the sink. Wickes want £800 for the whole job.", supplierAsk],
    ["a whole-job total on an unsettled rate", "Strip out the units and fit the sink. £800 for the whole job. Weekend rate is double and they've said Saturday.", /£800 is not kept/u],
    ["a room total on an unsettled rate", "Kitchen. Strip out the units. Fit the sink. £800 in total for the kitchen. Weekend rate is double and they've said Saturday.", /£800 is not kept/u],
    // Round 2 P3-9: the option's own question (Reader B already opens it on v2/main with its "not read exactly" question).
    ["an unchosen option's whole-job total", "Strip out the units and fit the sink. Either £800 for the whole job with oak doors or £950 with the gloss, she'll choose.", /one of the options|£800 for the whole job with oak doors or £950 with the gloss, she'll choose”\. Check that price/u],
  ] as const)("a held total is never kept: %s", (_name, text, ask) => {
    for (const read of [capture(text), reader(text)]) {
      expect(read.prices.filter(price => price !== null)).toEqual([]);
      expect(read.rooms).toEqual([]);
      expect(read.whole).toBeNull();
      expect(read.questions.some(question => ask.test(question))).toBe(true);
      expect(read.questions.some(question => /Add a price to each line/u.test(question))).toBe(false);
    }
  });

  // #1398 desktop round 3 P1-1 and P1-2: a waiver of "any of it" and the builder's cost said after the fitted item's price
  // hold that price in both readers; the other job keeps its own.
  it.each([
    ["Paint the walls for £200. Caulk is £8 but I won't charge you for any of it.", 20000],
    ["Fit the basin for £90. Fit the Wickes tap at £60, that's what it costs me.", 9000],
    ["Fit the basin for £90. Fit the Wickes tap that the supplier quoted me £60.", 9000],
    // #1398 desktop round 4 P1-1 to P1-3.
    ["Fit the basin for £90. Fit the Wickes tap at £60, that's what Wickes charge me.", 9000],
    ["Paint the walls for £200. Caulk is £8 but I won't charge you for the tube of caulk.", 20000],
    ["Paint the walls for £200. Caulk is £8, I'm not charging you for it.", 20000],
    // #1398 desktop round 5 P1-1 and P1-2 (conservative: only fitting words or the next job may follow a fitted supplier
    // item's price, and a waiver names something else only when it names a known separate charge).
    ["Fit the basin for £90. Fit the Wickes tap at £60, that's the cost to me.", 9000],
    ["Fit the basin for £90. Fit the Wickes tap at £60, that's what I pay for it.", 9000],
    ["Paint the walls for £200. Caulk is £8 but I won't charge you for a tube of it.", 20000],
    // #1398 desktop round 6 P1-1 to P1-3: a waiver naming the priced item's own words, a ", supply …" that starts no job, and
    // a waiver said on the next line.
    ["Paint the walls for £200. Skirting is £80 but I won't charge you for the skirting.", 20000],
    ["Paint the walls for £200. Skip hire is £250 but I won't charge you for the skip hire.", 20000],
    ["Fit the basin for £90. Fit the Wickes tap at £60, supply cost to me.", 9000],
    ["Paint the walls for £200\nCaulk is £8\nI won't charge for it", 20000],
    // #1398 desktop round 7 P1-1 to P1-3 (conservative: work words are never another charge; any cost word is the item's).
    ["Paint the walls for £200. Caulk is £8 but I won't charge you for supplying the caulk.", 20000],
    ["Paint the walls for £200. Fit the skirting, £80 but I won't charge you for the skirting.", 20000],
    ["Fit the basin for £90. Fit the Wickes tap at a trade cost to me of £60.", 9000],
    // #1398 desktop round 8 P1-1.
    ["Fit the basin for £90. Fit the Wickes tap at a trade price to me of £60.", 9000],
  ] as const)("only the other job's price is kept: %s", (text, kept) => {
    for (const read of [capture(text), reader(text)]) {
      expect(read.prices.filter(price => price !== null)).toEqual([kept]);
      // Reader B already opens the caulk on v2/main with its own "Confirm price" question quoting the words.
      expect(read.questions.some(question => supplierAsk.test(question) || /(?:Caulk|Skirting|Skip hire) is £|Fit the skirting, £/u.test(question))).toBe(true);
    }
  });

  // #1398 desktop round 7 P1-1: waiving the fitting of the priced work holds its price in both readers.
  it("a waived fitting is asked about", () => {
    for (const read of [capture("Fit the basin for £90 but I won't charge you for fitting it."), reader("Fit the basin for £90 but I won't charge you for fitting it.")])
      expect(read.prices).toEqual([null]);
  });

  // #1398 desktop round 9 P1-1 and P1-2: a supplier named in the next sentence, and a waiver that also names fitting.
  it.each([
    ["Fit the Wickes tap at £60. That's their price, not mine.", [null, null]],
    ["Fit the basin for £90 but I won't charge you for delivery or fitting.", [null]],
  ] as const)("held in both readers: %s", (text, expected) => {
    for (const read of [capture(text), reader(text)]) expect(read.prices).toEqual(expected);
  });

  // #1398 desktop round 8 P1-2: waiving the removal of the priced removal holds its price in both readers.
  it("a waived removal is asked about", () => {
    const text = "Remove the old bath for £50 but I won't charge you for the removal.";
    for (const read of [capture(text), reader(text)]) expect(read.prices).toEqual([null]);
  });

  // #1398 desktop round 5 P2-3: fitting one supplier's item then another's keeps both fitting prices.
  it("two fitted supplier items keep their own prices", () => {
    const text = "Fit the Wickes tap for £90, fit the Screwfix basin for £120.";
    for (const read of [capture(text), reader(text)]) expect(read.prices).toEqual([9000, 12000]);
  });

  // #1398 desktop review P2-7: the builder's own total is kept whichever order the supplier's figure is said in.
  it.each([
    "Kitchen. Strip out the units. Fit the sink. Wickes want £800 in total for the kitchen. My price is £800 in total for the kitchen.",
    "Kitchen. Strip out the units. Fit the sink. My price is £800 in total for the kitchen. Wickes want £800 in total for the kitchen.",
  ])("keeps the builder's room total beside a supplier's: %s", text => {
    const job = readSpokenJob("s", text);
    expect(job.areaPrices.map(price => price.pence)).toEqual([80000]);
    const kept = job.areaPrices[0]!.provenance;
    expect(kept.kind === "extracted" && text.slice(kept.span.start - 12, kept.span.start)).toBe("My price is ");
    expect(amountAccounting(job, text).issues).toEqual([]);
  });

  it("a stated job total no longer matching the lines after a hold is left out", () => {
    const text = "JOB: Kitchen £300 total\nITEM: Fit sink | £240\nITEM: Wickes price for tap | £60";
    for (const read of [capture(text), reader(text)]) {
      expect(read.prices).toEqual([24000, null]);
      expect(read.whole).toBeNull();
      // #1398 desktop review P2-5: the total left out is still asked about.
      expect(read.questions.some(question => question.includes("£300"))).toBe(true);
    }
    for (const output of [parseCaptureFixture("s", text), readSpokenJob("s", text)]) expect(amountAccounting(output, text).issues).toEqual([]);
  });

  it.each([
    ["the fitting of a supplier's item", "Fitting the Screwfix tap is £60.", [6000]],
    ["labour with the customer buying the material", "Lay the laminate, three hundred and fifty pounds labour, they're buying it themselves.", [35000]],
    ["a supplier named in the work", "Supply and fit the Howdens kitchen, one thousand nine hundred and fifty pounds.", [195000]],
    // #1398 desktop review P2-4: waiving a different charge leaves the work's price alone.
    ["a waiver that names something else", "Fit the basin for £90, I won't charge for delivery.", [9000]],
    // Round 2 P2-5, P2-6.
    ["a waiver with 'you' naming something else", "Fit the basin for £90, I won't charge you for delivery.", [9000]],
    ["their price said as not the price", "Fit the basin for £90, that's my price not their price.", [9000]],
  ] as const)("keeps the price: %s", (_name, text, kept) => {
    // Round 2 P3-9: each reader keeps the price on its own; Reader A opens the laminate labour half on v2/main already.
    expect(capture(text).prices).toEqual(kept);
    expect(reader(text).prices).toEqual(/they're buying it/u.test(text) ? [null] : kept);
    // Reader A leaves "labour, they're buying it" open on v2/main already (a labour half); it never asks the supplier question.
    for (const read of [capture(text), reader(text)]) expect(read.questions.some(question => supplierAsk.test(question))).toBe(false);
  });
});
