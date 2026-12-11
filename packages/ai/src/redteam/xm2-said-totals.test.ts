import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { parseCaptureFixture } from "../capture-fixture-parser.js";
import { openSaidTotalProposal } from "../said-total-rows.js";

// XM-2 (8 Dec cross-model stress test, SQ-ST-07): a total said over work priced in the same note was saved as one more
// row, double counting it. Its price is opened with one question; nothing is ever set.
const sourceId = "00000000-0000-4000-8000-000000000001";
const spoken = (text: string) => text.toLowerCase().replace(/[.,;:!?…]+/gu, "").replace(/\s+/gu, " ").trim();
async function prices(text: string) {
  const capture = await extractCaptureFixture(sourceId, text, "xm2"), reader = readSpokenJob(sourceId, text);
  return { capture: capture.lines.map(line => line.unitPricePence.value), reader: reader.lines.map(line => line.unitPricePence.value),
    asked: capture.questions.map(item => item.question.value).filter(value => /a total for the work said with it/u.test(value)) };
}

describe("XM-2 a total over priced work is asked, never saved as its own row", () => {
  it.each([
    ["Skim the back bedroom six hundred and forty pounds. Float and set the front bedroom five hundred and twenty pounds. Both bedrooms together one thousand one hundred and sixty pounds.", 116000],
    ["Fit eight wall units at forty five pounds each and six base units at fifty five pounds each. Total for the kitchen fit is six hundred and ninety pounds.", 69000],
    ["skim the back bedroom, two hundred and sixty pounds. landing ceiling, one hundred and ninety pounds. so is that everything? yeah that's four hundred and fifty pounds for the two", 45000],
    ["Bathroom: shower tray fit 220 pound, tiles shower 14 metre at 38 pound metre, mixer 85 pound. Whole bathroom 837 pound", 83700],
    ["Kitchen at CF10 3AX, total is two thousand six hundred pounds. That's the units fit, nine hundred pounds, tiling, eleven hundred, and the rest is the plumbing, six hundred.", 260000],
  ])("%s", async (text, total) => {
    for (const note of [text, spoken(text)]) {
      const got = await prices(note);
      expect(got.capture, note).not.toContain(total);
      expect(got.reader, note).not.toContain(total);
      if (note === text) expect(got.asked.length, note).toBeGreaterThan(0);
    }
  });

  it.each([
    // The job's own price, said first with nothing priced before it.
    ["Full rewire of the three bed semi, new consumer unit and the test certificate included, the whole lot comes to four thousand two hundred pounds. If they want outside lights, that's another hundred and sixty on top.", 420000],
    ["Item one, lay the patio, twenty two square metres, total two thousand six hundred and forty pounds. Item two, skip hire, two hundred and sixty pounds.", 264000],
    ["Kitchen wall tiles, fit only, labour and adhesive together three hundred and ten pounds. Utility floor, somewhere between one eighty and two hundred.", 31000],
    ["Full kitchen, total for labour is four thousand two hundred pounds. Plinth heater install, a hundred and forty five.", 420000],
    ["Whole house exterior, render painting four thousand two hundred pounds. Woodwork, all windows and doors, one thousand six hundred and fifty.", 420000],
    // "in all" naming the rooms, not summing them; "put … together" is a job.
    ["Paint the five bedroom doors, a hundred pounds. Gloss skirting in all bedrooms, two hundred and twenty pounds.", 22000],
    ["hang three doors at sixty quid a door fit the curtain poles two fifty put the flatpack wardrobe together eighty-five pounds", 8500],
    // "£135 total" closes the row before; a cue several pieces of work earlier is about that work.
    ["main bedroom fit new architrave to all three £135 total build an alcove wardrobe £1250", 125000],
    ["skim the walls four hundred and forty pounds but i'll knock ten percent off if they do both rooms together porch patch repair sixty five pounds", 6500],
  ])("keeps the job's own price: %s", async (text, price) => {
    const got = await prices(text);
    expect(got.capture, text).toContain(price);
    expect(got.asked, text).toHaveLength(0);
  });

  it.each([
    // Pre-review P2: weaker words ("whole X", "together", "in all", "all told") after other work are one more piece of
    // work unless the earlier rows add up to the figure, or the "whole" names something already priced.
    ["Fix tap sixty pounds. Whole bathroom refit two thousand pounds.", 200000],
    ["Tap sixty pounds. Then the whole kitchen ceiling, two hundred and forty pounds.", 24000],
    ["Fix the tap £60. Whole kitchen £8,000.", 800000],
    ["Gutters eighty pounds. Fascias in all, three hundred pounds.", 30000],
    ["Kitchen ceiling £200. Hall and stairs together £550.", 55000],
    ["Boiler service £90. Extractor fan supply and fit, together £150.", 15000],
    ["Bathroom tiles £400. Tiling in all, £800.", 80000],
    ["Socket swap £45. Rewire, all told, £3,200.", 320000],
  ])("keeps a single piece of work said with weaker words: %s", async (text, price) => {
    const got = await prices(text);
    expect(got.reader, text).toContain(price);
    expect(got.asked, text).toHaveLength(0);
  });

  it.each([
    // "together" summing the two rooms priced just before it, and "whole" naming the room already priced.
    ["Hall £250. Stairs £300. Hall and stairs together £550.", 55000],
    ["Bathroom: tray £220, mixer £85. Whole bathroom £305.", 30500],
  ])("asks when the weaker words add up the earlier rows: %s", async (text, total) => {
    const got = await prices(text);
    expect(got.capture, text).not.toContain(total);
    expect(got.reader, text).not.toContain(total);
  });

  it("a cue said several pieces of work before the price belongs to that work", async () => {
    const text = "Skirting £120 for the hall. All in for the landing ceiling with coving, new light fitting, lining paper, filler, £300.";
    expect((await prices(text)).asked).toHaveLength(0);
  });

  it("stays linear on a long run-on note full of cues", () => {
    const text = "skim the wall £40 both rooms together total all in comes to £80 ".repeat(700);
    const proposal = parseCaptureFixture(sourceId, text);
    openSaidTotalProposal(text, proposal);
    const began = performance.now();
    openSaidTotalProposal(text, proposal);
    expect(performance.now() - began).toBeLessThan(250);
  });
});
