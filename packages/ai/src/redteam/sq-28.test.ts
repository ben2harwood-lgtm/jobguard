import { describe, expect, it } from "vitest";
import { amountAccounting } from "./amount-accounting.js";
import { questionsOf, readers } from "./no-punctuation.js";

const work = "make that damaged section of wall by the old front door good";

describe.each(Object.entries(readers))("SQ-28 %s", (_name, read) => {
  it("asks for the named door's price after a spoken discount and leaves the window alone", () => {
    const text = "Fit door £300. Fit window £180. Knock two hundred off the door.";
    const draft = read(text);
    expect(draft.lines.map(line => line.unitPricePence.value)).toEqual([null, 18000, null]);
    expect(questionsOf(draft)).toContainEqual(expect.stringContaining("Confirm the price for “Fit door” after the discount"));
    expect(amountAccounting(draft, text).issues).toEqual([]);
  });

  it("keeps both prices when the discount is off the lot", () => {
    const draft = read("Fit door £300. Fit window £180. Knock two hundred off the lot.");
    expect(draft.lines.map(line => line.unitPricePence.value)).toEqual([30000, 18000, null]);
    expect(questionsOf(draft)).toContainEqual(expect.stringContaining("add the discount to the quote"));
  });

  it("keeps a long make-that instruction open and the next job separate", () => {
    const text = `Fit gate £300 ${work} then paint the stairs £120`;
    const draft = read(text);
    expect(draft.lines.map(line => line.unitPricePence.value)).toEqual([null, null, 12000]);
    expect(draft.lines[1]!.description.value).toBe(work);
    expect(draft.lines[1]!.description.provenance).toMatchObject({
      kind: "extracted", span: { start: text.indexOf(work), end: text.indexOf(work) + work.length },
    });
    expect(draft.lines[2]!.description.value).toBe("paint the stairs");
    expect(questionsOf(draft)).toContainEqual(expect.stringContaining(`“${work}”: is this more work or a correction?`));
    expect(amountAccounting(draft, text).issues).toEqual([]);
  });

  it("keeps one open row when the long instruction starts the note", () => {
    const draft = read(`${work} then paint the stairs £120`);
    expect(draft.lines.map(line => [line.description.value, line.unitPricePence.value])).toEqual([
      [work, null], ["paint the stairs", 12000],
    ]);
  });

  it("keeps an unjoined run-on amount in the correction question", () => {
    const draft = read("Make that wall good paint the hall £300");
    expect(draft.lines.every(line => line.unitPricePence.value === null)).toBe(true);
    expect(questionsOf(draft)).toContainEqual(expect.stringMatching(/spoken correction.*£300/u));
  });
});
