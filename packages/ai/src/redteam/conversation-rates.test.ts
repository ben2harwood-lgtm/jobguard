import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { plainDraft } from "../capture-fixture-parser.js";
import { checkSpokenNumbers, readSpokenJob } from "../context-reader.js";

const sourceId = "00000000-0000-4000-8000-000000000001";
const repeatedRates = [
  "Kitchen tiling is 8 square metres at thirty-five pounds per square metre; call the tiling line £280, labour included, tiles supplied by you.",
  "I’ll paint the lounge walls, 42 square metres at £11.50 a square metre for labour and paint, making £483.",
  "For the utility room, install three base units at £110 per unit; that fitting labour totals £330, units not included.",
];

describe("conversation rate extensions", () => {
  it.each(repeatedRates)("keeps the rate and extension together without a detached priced fragment: %s", async text => {
    const capture = await extractCaptureFixture(sourceId, text, "rate-extensions");
    const { timeline: _timeline, ...context } = readSpokenJob(sourceId, text);
    for (const result of [capture, context, checkSpokenNumbers(context, text)]) {
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0]!.unitPricePence.value).toBeNull();
      expect(result.lines[0]!.description.value).toMatch(/tiling|lounge walls|base units/u);
      const provenance = result.lines[0]!.description.provenance;
      expect(provenance.kind).toBe("extracted");
      if (provenance.kind !== "extracted") throw new Error("Expected source citation");
      expect(text.slice(provenance.span.start, provenance.span.end)).toBe(result.lines[0]!.description.value);
      expect(result.questions.some(question => /quantity, rate and stated line total/u.test("text" in question ? question.text : question.question.value))).toBe(true);
    }
    expect(context.wholeJobPrice).toBeNull();
    expect(context.areaPrices).toEqual([]);
  });

  it.each([
    repeatedRates[1]!.replace("£483", "£490"),
    repeatedRates[1]!.replace("£11.50", "about £11.50"),
    repeatedRates[1]!.replace("£483.", "£483 including VAT."),
    repeatedRates[2]!.replace("£330", "£300"),
  ])("does not choose a rate or total when arithmetic, qualifications or VAT need review: %s", async text => {
    const capture = await extractCaptureFixture(sourceId, text, "rate-extensions-open");
    const context = readSpokenJob(sourceId, text);
    for (const result of [capture, context]) {
      expect(result.lines.every(line => line.unitPricePence.value === null)).toBe(true);
      expect(result.questions.length).toBeGreaterThan(0);
    }
    expect(context.wholeJobPrice?.pence ?? null).toBeNull();
    expect(context.areaPrices.every(price => price.pence === null)).toBe(true);
  });

  it.each([
    "Fit three base units at £110 per unit.",
    "Paint the lounge walls, 42 square metres at £11.50 a square metre.",
  ])("preserves an ordinary count or measure times rate: %s", async text => {
    const capture = await extractCaptureFixture(sourceId, text, "ordinary-rates");
    const context = readSpokenJob(sourceId, text);
    for (const result of [capture, context]) {
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0]!.unitPricePence.value).toBe(text.includes("£110") ? 11000 : 1150);
      expect(result.lines[0]!.quantity.value).toBe(text.includes("£110") ? "3" : "42");
    }
  });

  it.each([
    "Fit three base units at £110 per unit; paint the door for £330.",
    "Fit three base units at £110 per unit; call the painting line £330.",
    "Fit three base units at £110 per unit; that fitting labour totals £330; install the sink for £85.",
    "The porch roof felt is 10 square metres at £17.50 per square metre supplied, £175 materials; installation is £240 labour.",
    "Fit three base units at £110 per unit. The whole job is £330 in total.",
    "Fit three base units at £110 per unit. Kitchen total £330.",
  ])("leaves independent prices and explicit aggregate totals on their ordinary path: %s", async text => {
    const draft = plainDraft(text);
    expect(draft.notes.some(note => /quantity, rate and stated line total/u.test(note))).toBe(false);
    expect(draft.lineCoversTotal).not.toBe(true);
    const capture = await extractCaptureFixture(sourceId, text, "rate-near-miss");
    const context = readSpokenJob(sourceId, text);
    expect(capture.questions.some(question => /quantity, rate and stated line total/u.test(question.question.value))).toBe(false);
    expect(context.questions.some(question => /quantity, rate and stated line total/u.test(question.text))).toBe(false);
  });

  it("preserves separately priced materials and labour in both readers", async () => {
    const text = "Supply the boards for £175. Fit the boards for £240.";
    const capture = await extractCaptureFixture(sourceId, text, "separate-materials-labour");
    const context = readSpokenJob(sourceId, text);
    for (const result of [capture, context]) {
      expect(result.lines.map(line => line.unitPricePence.value)).toEqual([17500, 24000]);
    }
  });
});
