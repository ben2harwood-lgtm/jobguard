import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { loadSqSt, wrongFigures } from "./sq-st-regression.js";

const sourceId = "00000000-0000-4000-8000-000000000001";

// SQ-ST-01 (7 Dec stress test, app_wrong-f1): a said total ("Total for the bathroom £740", "Upstairs comes to £X",
// "The whole lot £1,910") is checked against the rows and never saved as another row.
const cases = loadSqSt("SQ-ST-01-said-totals.v1.json");

describe("SQ-ST-01 a said total is never an extra row", () => {
  it.each(cases.map(item => [item.id, item] as const))("%s", async (_id, item) => {
    const wrong = await wrongFigures(item);
    if (item.status === "open-finding") expect(wrong, `${item.id} now passes: change its status to pass`).not.toEqual([]);
    else expect(wrong).toEqual([]);
  });
});

// #1309 pre-review P1-1: a clause that opens like a total but names work is never dropped as a total. Its row stays,
// with the price open and asked; the rows either side keep their prices.
const workTotals = ["Total rewire £4,500", "Total rewire, four thousand five hundred pounds", "Full rewire total £4,500",
  "Total refit of the bathroom £5,000", "Total strip out of the kitchen £800", "Total renovation £20,000", "Whole house repaint £3,200",
  "Whole house replaster £6,000", "Whole roof re-felt £2,000", "Whole job of the patio £1,800", "Whole thing painted £900",
  "That lot of guttering replaced £400", "The fence panels come to £600", "All together for the decking £1,200",
  "Front room is £600 to paint", "Kitchen is £4,000 for the units"];
describe("SQ-ST-01 work that opens like a total keeps its row and asks", () => {
  it.each(workTotals)("%s", async clause => {
    const text = `Fit new toilet £150. ${clause}. Fit outside light £120.`;
    const proposal = await extractCaptureFixture(sourceId, text, "sq-st-01-work");
    const reader = readSpokenJob(sourceId, text);
    for (const lines of [proposal.lines, reader.lines]) {
      expect(lines.map(line => line.unitPricePence.value)).toEqual([15000, null, 12000]);
      expect(lines[1]!.description.value.toLowerCase()).toContain(clause.split(/[ ,]/u)[1]!.toLowerCase());
    }
    expect(proposal.questions.map(item => item.question.value).join("\n")).toContain("a total, or the price for this work?");
    expect(reader.questions.map(item => item.text).join("\n")).toMatch(/Confirm price/u);
  });
});
