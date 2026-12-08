import { describe, expect, it } from "vitest";
import { checkSpokenNumbers, readSpokenJob } from "../context-reader.js";
import { questionsOf, readers } from "./no-punctuation.js";

const examples = [
  ["we're not going to take out the old units", "old units"],
  ["i'm not going to take down the shelves", "shelves"],
  ["they don't want us to board out the loft", "loft"],
  ["we aren't going to take up the lino", "lino"],
  ["and don't take out the old units", "units"],
  ["and the customer won't take down the old units", "units"],
  ["the client doesn't want us to board out the loft", "loft"],
] as const;

for (const [name, read] of Object.entries(readers)) describe(`spoken exclusions — ${name}`, () => {
  it.each(examples)("retains the charges on either side of “%s”", (negative, excluded) => {
    const text = `fit the gate for £125 ${negative} for eighty five pounds then paint the shed for £180`;
    const out = read(text);
    const priced = out.lines.filter(line => line.unitPricePence.value !== null);
    expect(priced.map(line => line.unitPricePence.value)).toEqual([12500, 18000]);
    expect(priced.map(line => line.description.value)).toEqual(["fit the gate", "paint the shed"]);
    expect(questionsOf(out).some(question => question.includes(excluded) && question.includes("eighty five pounds"))).toBe(true);
  });
  it.each([".", ", then paint the shed for £180.", " then paint the shed for £180."])("handles partial recogniser punctuation (%s)", ending => {
    const text = "Shed project. Fit the gate for £125 we're not going to take out the old units for £85" + ending;
    const out = read(text);
    expect(out.lines.filter(line => line.unitPricePence.value !== null).map(line => line.unitPricePence.value))
      .toEqual(ending === "." ? [12500] : [12500, 18000]);
    expect(questionsOf(out).some(question => question.includes("old units") && question.includes("£85"))).toBe(true);
  });
  it.each([
    ["I can repaint the front door for £160.", "Could do the garage door too for £290, but leave that off the quote.", "front door", 16000, "£290"],
    ["The agreed price for tiling the splashback is £320.", "I could also tile behind the cooker for £90, but we’re not doing that today.", "splashback", 32000, "£90"],
  ] as const)("holds a declined optional price following %s", (prior, excluded, job, priorPence, excludedPrice) => {
    const text = prior + " " + excluded, out = read(text);
    expect(out.lines.map(row => row.unitPricePence.value)).not.toContain(Number(excludedPrice.slice(1)) * 100);
    expect(questionsOf(out).some(question => question.includes(excludedPrice))).toBe(true);
    if (name === "capture") {
      // The capture fallback retains the full source when the work has a conversational opener.
      expect(out.lines.some(row => row.description.value.includes(job))).toBe(true);
    } else {
      const priced = out.lines.filter(row => row.unitPricePence.value !== null);
      expect(priced.map(row => row.unitPricePence.value)).toEqual([priorPence]);
      expect(priced[0]!.description.value).toContain(job);
    }
    if ("areaPrices" in out) expect(out.areaPrices).toEqual([]);
    expect(out.wholeJobPrice?.pence).toBeUndefined();
  });
  it("recognises the same declined option after the recogniser drops the apostrophe", () => {
    const out = read("Fit the gate for £160. I could also tile behind the cooker for £90 but were not doing that today.");
    expect(out.lines.filter(row => row.unitPricePence.value !== null).map(row => row.unitPricePence.value)).toEqual([16000]);
    expect(questionsOf(out).some(question => question.includes("£90"))).toBe(true);
  });
  it("keeps confirmed charges on both sides of a clause that takes itself off the quote", () => {
    const out = read("Fit the gate for £160. Paint the door for £90, but leave that off the quote. Fit a shelf for £80.");
    expect(out.lines.filter(row => row.unitPricePence.value !== null).map(row => [row.description.value, row.unitPricePence.value]))
      .toEqual([["Fit the gate", 16000], ["Fit a shelf", 8000]]);
    expect(questionsOf(out).some(question => question.includes("£90"))).toBe(true);
  });
  it.each(["but we’re not doing that today", "but leave that off the paintwork", "but leave the hinges off the quote"])(
    "keeps an agreed job with a remark about timing or a different object: %s", tail => {
      const out = read(`Paint the front door for £160, ${tail}.`);
      expect(out.lines.map(row => row.unitPricePence.value)).toEqual([16000]);
    });
  it("keeps the negative in the synthetic recogniser's own wording", () => {
    const text = "liam new patio for twelve hundred pounds we have not going to take out the old units for eighty five pounds";
    const out = read(text);
    expect(out.lines.map(line => line.unitPricePence.value)).not.toContain(8500);
    expect(questionsOf(out).some(question => question.includes("old units") && question.includes("eighty five pounds"))).toBe(true);
    expect(out.lines.some(line => /\blay\b/iu.test(line.description.value))).toBe(false);
    if ("areaPrices" in out) expect(out.areaPrices.every(offer => offer.pence !== 8500)).toBe(true);
    expect(out.wholeJobPrice?.pence).not.toBe(8500);
  });
  it("recovers a proposed job after a withdrawn job and its explanation", () => {
    const text = "Replace the cracked kitchen worktop section, four hundred. Actually take the worktop off the quote, they're getting a stone company in. We can still reseal the sink for sixty.";
    const out = read(text);
    const sink = out.lines.find(line => line.description.value.toLowerCase().includes("sink"));
    expect(sink?.description.value).toMatch(/^reseal the sink/iu);
    expect(sink?.unitPricePence.value).toBeNull();
    expect(questionsOf(out).some(question => question.includes("reseal the sink") && /price/iu.test(question))).toBe(true);
    expect(out.lines.filter(line => line.unitPricePence.value !== null)).toHaveLength(0);
    expect(questionsOf(out).some(question => /worktop/iu.test(question) && /correction/iu.test(question))).toBe(true);
  });
  it("keeps a discussion of the figure inside the correction", () => {
    const text = "Fit the kitchen worktop for £400. Actually take that off the quote. We can still change the price to £60.";
    const out = read(text);
    expect(out.lines.some(line => /^change the price/iu.test(line.description.value))).toBe(false);
    expect(out.lines.map(line => line.unitPricePence.value)).not.toContain(6000);
  });
  it("never gives the next withdrawn amount to preceding unpriced work", () => {
    const text = "fit the gate we are not going to take down the old units for £85 then fit the fence for £120";
    const out = read(text);
    expect(out.lines.find(line => line.description.value.includes("gate"))?.unitPricePence.value).toBeNull();
    expect(out.lines.filter(line => line.unitPricePence.value !== null).map(line => line.unitPricePence.value)).toEqual([12000]);
    expect(questionsOf(out).some(question => question.includes("old units") && question.includes("£85"))).toBe(true);
  });
  it("keeps affirmative work with the same phrasal verb", () => {
    const out = read("fit the gate for £125 then board out the loft for £85 then paint the shed for £180");
    expect(out.lines.map(line => line.unitPricePence.value)).toEqual([12500, 8500, 18000]);
  });
  it.each(["fit the gate", "fit it after all"])("asks when the withdrawal could cancel the preceding item: %s", work => {
    const out = read(`fit the gate for £125 we're not going to ${work} for £85 then paint the shed for £180`);
    expect(out.lines.filter(line => line.unitPricePence.value !== null).map(line => line.unitPricePence.value)).toEqual([18000]);
    expect(questionsOf(out).some(question => question.includes("£85"))).toBe(true);
  });
  it("keeps the price for a different action on the same object", () => {
    const out = read("fit the gate for £125 we're not going to paint the gate for £85 then paint the shed for £180");
    expect(out.lines.filter(line => line.unitPricePence.value !== null).map(line => line.unitPricePence.value)).toEqual([12500, 18000]);
  });
});

it("checks a proposed price against the withdrawal even if a reader missed the tail", () => {
  const first = "The agreed price for tiling the splashback is £320. ";
  const before = first + "I could also tile behind the cooker for £90";
  const { timeline: _timeline, ...proposal } = readSpokenJob("declined-option", before + ".");
  expect(proposal.lines.map(row => row.unitPricePence.value)).toEqual([32000, 9000]);
  const checked = checkSpokenNumbers(proposal, before + ", but we’re not doing that today.");
  expect(checked.lines.map(row => row.unitPricePence.value)).toEqual([32000, null]);
  expect(questionsOf(checked).some(question => question.includes("£90"))).toBe(true);
});
