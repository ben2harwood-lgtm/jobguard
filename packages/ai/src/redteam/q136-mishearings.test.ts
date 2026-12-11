import { describe, expect, it } from "vitest";
import { loadSqSt, wrongFigures, type SqStCase } from "./sq-st-regression.js";

// Q136 (planner, 8 Dec): recogniser mishearings as text transcripts (four/for, two/to/too, fifteen/fifty, thirteen/thirty,
// eighteen/eighty, hall/whole, tiles/towels, grout/grade and similar trade words, money words, split digits). Each quote
// must save the figure the builder meant or leave the row open with a question, never a wrong saved figure, both as
// typed (with punctuation) and as a recogniser without punctuation hears it. open-finding cases are named reader fixes.
const cases = loadSqSt("Q136-mishearings.v1.json");
const spoken = (text: string) => text.toLowerCase().replace(/[.,;:!?]+/gu, "").replace(/\s+/gu, " ").trim();

describe("Q136 a misheard quote never saves a wrong figure", () => {
  it.each(cases.flatMap(item => [[`${item.id} typed`, item], [`${item.id} spoken`, { ...item, text: spoken(item.text) } satisfies SqStCase]] as const))("%s", async (_id, item) => {
    const wrong = await wrongFigures(item);
    if (item.status === "open-finding") expect(wrong, `${item.id} now passes: change its status to pass`).not.toEqual([]);
    else expect(wrong).toEqual([]);
  });
});
