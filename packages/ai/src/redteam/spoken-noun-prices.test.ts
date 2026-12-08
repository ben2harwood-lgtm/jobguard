import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";

const source = "00000000-0000-4000-8000-000000000001";
const readers = {
  capture: (text: string) => extractCaptureFixture(source, text, "noun-prices"),
  contextual: (text: string) => readSpokenJob(source, text),
};

for (const [name, read] of Object.entries(readers)) describe(name, () => {
  it.each([
    ["We are doing the fence repair for £320. The neighbour paid £280 for a similar repair last month.", "fence repair", 32000],
    ["Last year we charged £410 for a similar shed roof repair. This shed roof repair is £465.", "shed roof repair", 46500],
    ["Their old invoice shows £230 for a boiler repair last winter. Our charge for this boiler repair is £275.", "boiler repair", 27500],
  ] as const)("keeps one current price on its named work: %s", async (text, work, price) => {
    const draft = await read(text);
    const priced = draft.lines.filter(line => line.unitPricePence.value !== null);
    expect(priced.map(line => line.unitPricePence.value)).toEqual([price]);
    const description = priced[0]!.description;
    expect(description.value.toLowerCase()).toContain(work);
    if (description.provenance.kind !== "extracted") throw new Error("Expected original work words");
    expect(text.slice(description.provenance.span.start, description.provenance.span.end)).toBe(description.value);
    const provenance = priced[0]!.unitPricePence.provenance;
    if (provenance.kind !== "extracted") throw new Error("Expected original price words");
    expect(text.slice(provenance.span.start, provenance.span.end)).toBe(`£${price / 100}`);
    expect(draft.wholeJobPrice ?? null).toBeNull();
    if ("areaPrices" in draft) expect(draft.areaPrices).toEqual([]);
  });
  it("keeps a spoken price with its named repair", async () => {
    const draft = await read("Our price for the gutter repair is two hundred and fifty pounds.");
    expect(draft.lines.map(line => [line.description.value.toLowerCase().includes("gutter repair"), line.unitPricePence.value]))
      .toEqual([[true, 25000]]);
  });
  it("uses the named single repair and exactly transcribed amount from a spoken clip", async () => {
    const text = "the gutter repair is one hundred and ten pounds";
    const draft = await read(text);
    expect(draft.lines).toHaveLength(1);
    expect(draft.lines[0]!.description.value).toContain("gutter repair");
    expect(draft.lines[0]!.unitPricePence.value).toBe(11000);
    const span = draft.lines[0]!.unitPricePence.provenance;
    if (span.kind !== "extracted") throw new Error("Expected the spoken amount's citation");
    expect(text.slice(span.span.start, span.span.end)).toBe("one hundred and ten pounds");
  });
  it("keeps an approximate gutter repair open", async () => {
    const draft = await read("the gutter repair is roughly one hundred and ten pounds");
    expect(draft.lines.every(line => line.unitPricePence.value === null)).toBe(true);
  });
  it("keeps a conditional repair price open", async () => {
    const draft = await read("This boiler repair is £275 if the part is in stock.");
    expect(draft.lines.every(line => line.unitPricePence.value === null)).toBe(true);
  });
  it.each([
    ["The fixed price to repair the garden wall is £540; the drain might be another couple of hundred, depends what we find.", "couple of hundred"],
    ["Our fixed price to repair the garden wall is £540. The drain could cost £200, depending on access.", "£200"],
    ["The fixed price to repair the garden wall is £540. The drain might be £200.", "£200"],
  ])("keeps definite work and separately stated possible work: %s", async (text, tentative) => {
    const draft = await read(text);
    expect(draft.lines).toHaveLength(2);
    const [wall, drain] = draft.lines;
    expect(wall!.description.value.toLowerCase()).toContain("repair the garden wall");
    expect(wall!.unitPricePence.value).toBe(54000);
    expect(drain!.description.value.toLowerCase()).toContain("drain");
    expect(drain!.description.value).toContain(tentative);
    expect(drain!.unitPricePence.value).toBeNull();
    const questions = draft.questions.map(q => "text" in q ? q.text : q.question.value);
    expect(questions.some(q => /drain/iu.test(q))).toBe(true);
    expect(draft.wholeJobPrice ?? null).toBeNull();
  });
  it("keeps a qualified fixed-price statement open", async () => {
    const draft = await read("The fixed price to repair the garden wall is £540 including VAT. The drain might cost £200.");
    expect(draft.lines).toHaveLength(2);
    expect(draft.lines.every(line => line.unitPricePence.value === null)).toBe(true);
  });
  it("introduces a separate instruction when repair has an object", async () => {
    const text = "Fit the bathroom door for £140 repair the kitchen tap for £65";
    const draft = await read(text);
    expect(draft.lines.map(line => [line.description.value.toLowerCase(), line.unitPricePence.value]))
      .toEqual([["fit the bathroom door", 14000], ["repair the kitchen tap", 6500]]);
  });
});
