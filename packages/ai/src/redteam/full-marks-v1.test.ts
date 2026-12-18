import { describe, expect, it } from "vitest";
import { checkSpokenNumbers, readSpokenJob, understoodLabels } from "../context-reader.js";
import { jobUnderstandingV1 } from "@jobguard/core";
import { fullMarksCases } from "./full-marks-cases.js";

const { A, B, C, D } = fullMarksCases;
const read = (text: string) => readSpokenJob("walk", text);
const total = ({ lines }: ReturnType<typeof read>) => lines.reduce((sum, line) =>
  sum + BigInt(line.unitPricePence.value ?? 0) * BigInt(line.priceBasis === "each" ? line.quantity.value! : "1"), 0n);

describe("FM-V1 shared walks", () => {
  it("A counts the kitchen once and asks about an unclear wrap-up", () => {
    const job = read(A.text);
    expect(job.lines.map(line => line.unitPricePence.value)).toEqual([700000, 235000]);
    expect(job.wholeJobPrice?.pence).toBe(A.pence);
    expect(total(job)).toBe(BigInt(A.pence));
    const unclear = read(A.unclear);
    expect(total(unclear)).toBe(BigInt(A.pence));
    expect(unclear.questions.some(q => q.text.includes("9350"))).toBe(true);
  });

  it.each([B.text, B.unclear, B.extra])("B leaves the disputed subtotal open and keeps the garden: %s", text => {
    const job = read(text);
    expect(job.lines.map(line => line.unitPricePence.value).filter(value => value !== null)).toEqual([200000, 37000, 43000]);
    expect(total(job)).toBe(BigInt(B.pence));
    expect(job.questions.some(q => q.text.includes("2370"))).toBe(true);
  });

  it("C keeps both taps and the cistern", () => {
    const job = read(C.text);
    expect(job.lines).toMatchObject([
      { description: { value: "Fit two taps" }, quantity: { value: "2" }, priceBasis: "each", unitPricePence: { value: 8500 } },
      { description: { value: "Replace the cistern" }, unitPricePence: { value: 14500 } },
    ]);
    expect(total(job)).toBe(BigInt(C.pence));
  });

  it("D corrects just the handles and keeps both exact passages in order", () => {
    const job = read(D.text);
    expect(total(job)).toBe(BigInt(D.pence));
    expect(job.lines.map(line => [line.areaKey, line.quantity.value, line.unitPricePence.value, !!line.correctedByVoice]))
      .toEqual([["kitchen", "4", 3000, true], ["hall", null, 20000, false], ["kitchen", null, 6000, false]]);
    expect(job.questions).toEqual([]);
    const handles = job.lines[0]!;
    expect(handles.description.value).toBe("Fit four new door handles");
    expect(understoodLabels("walk", D.text, [{ start: D.text.indexOf("Fit"), description: handles.description.value }], job))
      .toMatchObject([{ room: "Kitchen", roomInferred: false }]);
    expect(handles.correctionSpans?.map(({ start, end }) => D.text.slice(start, end))).toEqual([
      "Fit three new door handles at £25 each", "Back in the kitchen, make that four handles, thirty each",
    ]);
    for (const field of [handles.quantity, handles.unitPricePence]) {
      const p = field.provenance;
      expect(p.kind === "extracted" && D.text.slice(p.span.start, p.span.end)).toBe(field === handles.quantity ? "four" : "thirty");
    }
    const { timeline: _, ...saved } = structuredClone(job);
    expect(checkSpokenNumbers(saved, D.text)).toEqual(saved);
    saved.lines[0]!.unitPricePence.value = 99999;
    expect(checkSpokenNumbers(saved, D.text).lines[0]!.unitPricePence.value).toBeNull();
  });
});

const handles = "Kitchen. Fit three handles at £25 each.";
describe("FM-V1 correction boundary", () => {
  it.each([
    ["Make that four handles.", "4", 2500],
    ["Change the handles to four at £30 each.", "4", 3000],
    ["Actually, four handles at £30.50 each.", "4", 3050],
    ["No, four handles at £30 each.", "4", 3000],
    ["Make that the handles £30 each.", "3", 3000],
  ])("applies an exact correction under the current heading: %s", (words, count, rate) => {
    const job = read(`${handles} ${words}`);
    expect(job.lines).toMatchObject([{ correctedByVoice: true, quantity: { value: count }, priceBasis: "each", unitPricePence: { value: rate } }]);
    expect(job.questions).toEqual([]);
  });

  it("uses the explicit return room even when another room has the same item", () => {
    const job = read(`${handles} Hall. Fit two handles at £50 each. Back in the kitchen. Make that four handles at £30 each.`);
    expect(job.lines.map(line => [line.quantity.value, line.unitPricePence.value])).toEqual([["4", 3000], ["2", 5000]]);
  });

  it("treats a room return without a correction verb as new work", () => {
    const job = read(`${handles} Hall. Paint the ceiling for £200. Back in the kitchen, fit four handles at £30 each.`);
    expect(job.lines.map(line => line.unitPricePence.value)).toEqual([2500, 20000, 3000]);
    expect(job.lines.some(line => line.correctedByVoice)).toBe(false);
  });

  it.each([
    "Fit three handles at £25 each. Make that four handles, thirty each.",
    `${handles} Fit two brass handles at £40 each. Make that four handles, thirty each.`,
    `${handles} Make that four or five handles.`,
    `${handles} Make that four.`,
    `${handles} Make that four handles at a different price.`,
    `${handles} Make that four handles at £30 each including VAT.`,
    `${handles} Make that four handles at £30 a metre.`,
    `${handles} Make that four handles for £120.`,
    `${handles} Make that four handles at £30 each?`,
    "Kitchen. Fit three handles for £75. Make that four handles.",
    "Kitchen. Fit three handles for £75. Make that four.",
    "Kitchen. Fit three handles at £25 each plus VAT. Make that four handles, thirty each.",
  ])("asks without applying an unsafe correction: %s", text => {
    const job = read(text);
    expect(job.lines.some(line => line.correctedByVoice)).toBe(false);
    expect(job.questions.some(q => /make that/iu.test(q.text))).toBe(true);
  });
});
describe("FM-V1 basis and confidence", () => {
  it.each([
    ["Kitchen. Fit the worktop for £250. Change the worktop to £260.", "line", 26000],
    ["Kitchen. Tile the floor 12.5 square metres at £20 per square metre. Change the floor to £25 per square metre.", "per_unit", 2500],
    ["In the kitchen fit three handles at £25 each, make that four handles, thirty each.", "each", 3000],
    ["Kitchen. Fit three handles at £25 each. Change the handles to £30 each.", "each", 3000],
    ["Kitchen. Fit three handles at £25 each. Make that four handles at thirty pounds each.", "each", 3000],
    ["kitchen fit three handles at twenty pounds each now the hall paint the ceiling for two hundred pounds back in the kitchen make that four handles thirty each", "each", 3000],
  ])("preserves the original basis in %s", (text, priceBasis, value) => {
    expect(read(text).lines[0]).toMatchObject({ correctedByVoice: true, priceBasis, unitPricePence: { value } });
  });

  it.each([
    "Kitchen job. Fit three handles at £25 each. Make that four handles.",
    "Kitchen. Fit three handles at £25 each. Make that four handles at £30 each. Or five.",
    "Kitchen. Fit three handles at £25 each. Make that four handles at £9999999999 each.",
    "Kitchen. Fit three handles at £25 each. Make that four handles. The price changes too.",
    "Kitchen. Fit three handles at £25 each. Fit one handle at £25 each. Make that four handles.",
    "Kitchen. Fit three handles at £25 each. Actually, four handles at £30.123 each.",
    "Kitchen. Fit three handles at £25 each. Back in the hall, make that four handles.",
    "Kitchen. Fit three handles at £25 each. Make that four taps at £30 each.",
  ])("does not guess: %s", text => {
    const job = read(text);
    expect(job.lines.some(line => line.correctedByVoice)).toBe(false);
    expect(job.questions.length).toBeGreaterThan(0);
  });

  it("does not keep a corrected rate heard unclearly", () => {
    const start = D.text.indexOf("thirty");
    const job = readSpokenJob("walk", D.text, { unsure: [{ start, end: start + 6 }] });
    expect(job.lines[0]!.unitPricePence.value).toBeNull();
    expect(job.questions.some(q => q.text.includes("thirty"))).toBe(true);
  });
});

it.each([
  "Kitchen. Fit three handles at £25 each. Back in the pantry, make that four handles, thirty each.",
  "Kitchen. Fit three handles at £25 each. In the bathroom, make that four handles, thirty each.",
  "Kitchen. Fit three handles and two hinges at £25 each. Make that four handles at £30 each.",
  "Kitchen. Fit three handles at £25 each. Make that four handles, thirty each or £50.",
  "Kitchen. Fit three handles at £25 each. Make that four handles at £30 each. No, five.",
  "Kitchen. Fit three handles at £25 each. Make that four handles at £30 or £40 each.",
  "Kitchen. Fit three handles at £25 each. Make that four handles, thirty each. Price to be confirmed.",
  "Kitchen. Fit three handles at £25 each. Make that four handles, thirty each. Or £40 each.",
])("rejects ambiguous scope and rates: %s", text => {
  const job = read(text);
  expect(job.lines.some(line => line.correctedByVoice)).toBe(false);
  expect(job.questions.length).toBeGreaterThan(0);
});

it("matches a spoken compound item without assigning the rate to other work", () => {
  const job = read("Kitchen. Fit three new door handles at £25 each. Make that four door handles, thirty each.");
  expect(job.lines).toMatchObject([{ correctedByVoice: true, quantity: { value: "4" }, unitPricePence: { value: 3000 } }]);
});

it.each([
  "Fit the worktop for £200. Change the worktop to £300.",
  "Kitchen. Fit three handles at £25 each. Change the handles to £50.",
  "Kitchen. Fit three handles at £25 each. Change the handles to £30 per metre.",
  "Kitchen. Fit the worktop for £200. Change the worktop to £300 including VAT.",
])("asks about an unresolved change instead of adding a charge: %s", text => {
  const job = read(text);
  expect(job.questions.length).toBeGreaterThan(0);
  expect(job.lines.some(line => line.correctedByVoice)).toBe(false);
  expect(job.lines.slice(1).every(line => line.unitPricePence.value === null)).toBe(true);

});

describe("FV-01 Reader A corrected lines", () => {
  // FV-01: the #1435 review 2 repair (findings 1-3 and 6), before any switch lets these corrected lines save.
  it("FV-01 an opened corrected line asks about the correction", () => {
    const { timeline: _, ...saved } = structuredClone(read(D.text));
    saved.lines[0]!.unitPricePence.value = 99999;
    const checked = checkSpokenNumbers(saved, D.text);
    expect([checked.lines[0]!.quantity.value, checked.lines[0]!.unitPricePence.value]).toEqual([null, null]);
    expect(checked.questions).toContainEqual({ lineIndex: 0,
      text: expect.stringContaining("Back in the kitchen, make that four handles, thirty each") });
    expect(checked.lines.map(line => line.unitPricePence.value)).toEqual([null, 20000, 6000]);
  });

  it.each(["handles", "Back in the kitchen"])("FV-01 an unsure %s in the correction is asked, never corrected silently", words => {
    const start = D.text.indexOf(words, D.text.indexOf("make that") - 25);
    const job = readSpokenJob("walk", D.text, { unsure: [{ start, end: start + words.length }] });
    expect(job.lines.some(line => line.correctedByVoice || line.correctionSpans)).toBe(false);
    expect(job.lines.some(line => line.quantity.value === "4" && line.unitPricePence.value === 3000)).toBe(false);
    expect(job.questions.some(q => q.text.includes("make that four handles"))).toBe(true);
  });

  it("FV-01 checking a corrected reading twice gives the same result, with its timeline or an added question", () => {
    const job = read(D.text);
    const asked = { ...job, questions: [{ text: "Is the hall door the front door?" }] };
    for (const given of [job, asked]) {
      const once = checkSpokenNumbers(structuredClone(given), D.text);
      expect(checkSpokenNumbers(structuredClone(once), D.text)).toEqual(once);
      expect(total({ ...once, timeline: [] })).toBe(BigInt(D.pence));
      expect(once.lines[0]).toMatchObject({ quantity: { value: "4" }, unitPricePence: { value: 3000 }, correctedByVoice: true });
      expect(once.questions).toEqual(given.questions);
    }
  });
});

describe("FV-01b Reader A corrected lines, review 2 findings 4 and 5", () => {
  it("a corrected reading is a valid job understanding (the strict lines schema takes the review flag and passages)", () => {
    const { timeline: _, ...saved } = read(D.text);
    expect(() => jobUnderstandingV1.parse(saved)).not.toThrow();
    expect(jobUnderstandingV1.parse(saved).lines[0]).toMatchObject({ correctedByVoice: true, correctionSpans: [{}, {}] });
  });

  it("change to a described thing is new work, not a held revision", () => {
    const job = read("Hall. Change the locks to 5 lever ones for £120.");
    expect(job.lines.map(line => line.description.value)).toEqual(["Change the locks to 5 lever ones"]);
    expect(job.questions.some(q => q.text.startsWith("A spoken correction was made"))).toBe(false);
  });

  it("a bare revision holds earlier lines only in the room it was said in", () => {
    const job = read("Kitchen. Fit new locks for £80. Hall. Fit new locks for £90. Change the locks to £100 including VAT.");
    const kitchen = job.lines.filter(line => line.areaKey === "kitchen");
    expect(kitchen.map(line => line.unitPricePence.value)).toEqual([8000]);
    expect(job.lines.filter(line => line.areaKey === "hall").every(line => line.unitPricePence.value === null)).toBe(true);
    expect(job.questions.some(q => q.text.startsWith("A spoken correction was made"))).toBe(true);
  });
});
