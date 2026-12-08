import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";

const sourceId = "00000000-0000-4000-8000-000000000001";

describe("fixed prices in conversational offers", () => {
  it.each([
    ["Right, so I can hang the bathroom mirror for £35, and that includes the wall plugs.", "hang the bathroom mirror", "£35", 3500, "wall plugs"],
    ["I can fit the new extractor fan for £140 with the fan and fitting included.", "fit the new extractor fan", "£140", 14000, "fan and fitting included"],
    ["I'll reseal the bath round the edge for £60, materials included.", "reseal the bath round the edge", "£60", 6000, "materials included"],
    ["I can replace the broken fence post and concrete it in for £145, post and concrete included.", "replace the broken fence post and concrete it in", "£145", 14500, "post and concrete included"],
    ["To patch that small hole in the hall plaster and sand it smooth, it'd be £75.", "patch that small hole in the hall plaster and sand it smooth", "£75", 7500, null],
    ["I'd charge £95 to replace that cracked kitchen tile, tile and adhesive included.", "replace that cracked kitchen tile", "£95", 9500, "tile and adhesive included"],
    ["For the garden gate latch, I can supply and fit a new one for £72.", "the garden gate latch, I can supply and fit a new one", "£72", 7200, null],
    ["That kitchen drawer's come off its runner; I can refit it for £32.", "That kitchen drawer's come off its runner; I can refit it", "£32", 3200, null],
    ["The price to clear the outside drain is £110, including the call-out and clearing it.", "clear the outside drain", "£110", 11000, "the call-out and clearing it"],
    ["For fixing that wobbly dining chair, it'd be £30 including glue and screws.", "fixing that wobbly dining chair", "£30", 3000, "glue and screws"],
    ["I'll supply and fit a replacement towel rail in there for £96 altogether.", "supply and fit a replacement towel rail in there", "£96", 9600, null],
  ] as const)("cites the complete scope and exactly one amount in %s", async (text, description, price, pence, term) => {
    const capture = await extractCaptureFixture(sourceId, text, "conversation-offer");
    const job = readSpokenJob(sourceId, text);
    for (const result of [capture, job]) {
      expect(result.lines).toHaveLength(1);
      const line = result.lines[0]!;
      expect(line.description.value).toBe(description);
      expect(line.unitPricePence.value).toBe(pence);
      expect(line.description.provenance).toMatchObject({
        kind: "extracted", span: { sourceId, start: text.indexOf(description), end: text.indexOf(description) + description.length },
      });
      expect(line.unitPricePence.provenance).toMatchObject({
        kind: "extracted", span: { sourceId, start: text.indexOf(price), end: text.indexOf(price) + price.length },
      });
      expect(result.wholeJobPrice ?? null).toBeNull();
    }
    expect(job.areaPrices).toEqual([]);
    if (term) {
      expect(capture.questions.some(question => question.question.value.includes(term))).toBe(true);
      expect(job.questions.some(question => question.text.includes(term))).toBe(true);
    }
  });

  it.each([
    ["I can fit the bathroom mirror for £35 if the wall plugs are included.", ["£35"]],
    ["I can repair the gate for between £95 and £115, fittings included.", ["£95", "£115"]],
    ["Right, I can fit the kitchen tap the supplier sells for £55, fittings included.", ["£55"]],
    ["I'd charge £95 to fit the cupboard door if the frame is sound.", ["£95"]],
    ["I can replace the front door for £150 including VAT.", ["£150"]],
  ] as const)("keeps the qualified amount open in %s", async (text, figures) => {
    const capture = await extractCaptureFixture(sourceId, text, "conversation-offer");
    const job = readSpokenJob(sourceId, text);
    for (const result of [capture, job]) {
      expect(result.lines.every(line => line.unitPricePence.value === null)).toBe(true);
      expect(result.wholeJobPrice ?? null).toBeNull();
    }
    expect(job.areaPrices).toEqual([]);
    for (const figure of figures) {
      expect(capture.questions.some(question => question.question.value.includes(figure))).toBe(true);
      expect(job.questions.some(question => question.text.includes(figure))).toBe(true);
    }
  });

  it("does not turn additional quoted work into an inclusion", async () => {
    const text = "I can replace the door for £95. Fit the latch for £35.";
    const capture = await extractCaptureFixture(sourceId, text, "conversation-offer");
    const job = readSpokenJob(sourceId, text);
    expect(capture.lines.map(line => line.unitPricePence.value)).toEqual([9500, 3500]);
    expect(job.lines.map(line => line.unitPricePence.value)).toEqual([9500, 3500]);
  });
});

describe("the current price in a dictated site note", () => {
  it.each([
    ["I told him seventy-four to change the hose connector and check it then. He was saying fifty for a tap he'd seen elsewhere.", "change the hose connector and check it then", "seventy-four", 7400, "fifty"],
    ["Put a hundred and twelve on hanging the mirror. It's the heavy round one. She paid ninety for the mirror online.", "hanging the mirror", "a hundred and twelve", 11200, "ninety"],
    ["Hundred quid for trimming the cupboard end panel. The door catches it.", "trimming the cupboard end panel", "Hundred quid", 10000, "catches it"],
    ["Right, where have I put my keys? Put a hundred and fifteen on sealing round the bath. The water's showing below.", "sealing round the bath", "a hundred and fifteen", 11500, "showing below"],
  ] as const)("binds the cited amount to the named work in %s", async (text, scope, amount, pence, note) => {
    const capture = await extractCaptureFixture(sourceId, text, "conversation-offer");
    const job = readSpokenJob(sourceId, text);
    for (const result of [capture, job]) {
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0]!.description).toMatchObject({ value: scope, provenance: {
        kind: "extracted", span: { start: text.indexOf(scope), end: text.indexOf(scope) + scope.length },
      } });
      expect(result.lines[0]!.unitPricePence).toMatchObject({ value: pence, provenance: {
        kind: "extracted", span: { start: text.indexOf(amount), end: text.indexOf(amount) + amount.length },
      } });
      expect(result.wholeJobPrice ?? null).toBeNull();
    }
    expect(job.areaPrices).toEqual([]);
    expect(capture.questions.some(question => question.question.value.includes(note))).toBe(true);
    expect(job.questions.some(question => question.text.includes(note))).toBe(true);
  });

  it.each([
    "I can fit the bathroom mirror for £35 all in. Only if the wall plugs are included.",
    "I can fit the bathroom mirror for £35 all in. Subject to approval.",
    "Pending approval, I can fit the bathroom mirror for £35 all in.",
  ])("keeps the next price after %s", async first => {
    const text = `${first} Fit the gate latch for £65.`;
    const capture = await extractCaptureFixture(sourceId, text, "conversation-offer");
    const job = readSpokenJob(sourceId, text);
    for (const result of [capture, job]) {
      const prices = result.lines.map(line => line.unitPricePence.value).filter(value => value !== null);
      expect(prices, JSON.stringify({ lines: result.lines.map(l => l.description.value), questions: result.questions })).toEqual([6500]);
      expect(result.wholeJobPrice ?? null).toBeNull();
    }
    expect(job.areaPrices).toEqual([]);
  });

  it.each([
    "I can fit the bathroom mirror for £35 all in. Only if the wall plugs are included.",
    "I can fit the bathroom mirror for £35 all in. That assumes the wall is sound.",
    "We can fit the mirror for £100, both together.",
    "I can fit the mirror for £100 all in pending approval.",
    "I can fit the mirror for £100 all in. Subject to approval.",
    "Pending approval, I can fit the mirror for £100 all in.",
    "Subject to confirmation, fit the mirror for £100 all in.",
    "I can fit the mirror for £100, pending approval.",
    "Put a hundred and twelve on hanging the mirror. Only if the wall is sound.",
    "Put down a hundred and fifteen for sealing round the bath. The water is showing below.",
    "I told her seventy-four to change the hose connector. That was last summer.",
    "She was saying a hundred and twelve for hanging the mirror. It has a thick frame.",
  ])("does not fix an ambiguous, conditional or reported amount in %s", async text => {
    const capture = await extractCaptureFixture(sourceId, text, "conversation-offer");
    const job = readSpokenJob(sourceId, text);
    for (const result of [capture, job]) {
      expect(result.lines.every(line => line.unitPricePence.value === null)).toBe(true);
      expect(result.wholeJobPrice ?? null).toBeNull();
    }
    expect(job.areaPrices).toEqual([]);
  });
});

describe("negated prices in a transcript", () => {
  it.each([
    ["for remember how long been short front of them anything but when things aren't one hundred and five pounds", "one hundred and five pounds"],
    ["The amount for the mirror isn't £105.", "£105"],
    ["The amount for the mirror isn’t £105 all in.", "£105"],
  ])("asks about a negated amount in %s", async (text, figure) => {
    const capture = await extractCaptureFixture(sourceId, text, "conversation-offer");
    const job = readSpokenJob(sourceId, text);
    for (const result of [capture, job]) {
      expect(result.lines.every(line => line.unitPricePence.value === null)).toBe(true);
      expect(result.wholeJobPrice ?? null).toBeNull();
    }
    expect(job.areaPrices).toEqual([]);
    expect(capture.questions.some(question => question.question.value.includes(figure))).toBe(true);
    expect(job.questions.some(question => question.text.includes(figure))).toBe(true);
  });

  it.each([
    "The mirror isn't £105. Fit the gate latch for £65. Replace the door handle for £45.",
    "Fit the gate latch for £65. Replace the door handle for £45. The screws aren't included.",
  ])("keeps independently stated prices in %s", async text => {
    const capture = await extractCaptureFixture(sourceId, text, "conversation-offer");
    const job = readSpokenJob(sourceId, text);
    for (const result of [capture, job]) {
      expect(result.lines.map(line => line.unitPricePence.value).filter(value => value !== null)).toEqual([6500, 4500]);
      expect(result.wholeJobPrice ?? null).toBeNull();
    }
    expect(job.areaPrices).toEqual([]);
  });
});
