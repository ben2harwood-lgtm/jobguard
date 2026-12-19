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

describe("SQ-34 a matching sum does not identify the work", () => {
  it.each([
    ["Paint the kitchen £200. Paint the bathroom £350. Hall and stairs together £550.", 2, "Hall and stairs together", "£550", [20000, 35000, null]],
    ["Paint the kitchen £200. Fit a door. Paint the bathroom £350. New windows and gates together £550.", 3, "New windows and gates together", "£550", [20000, null, 35000, null]],
    ["Hall and stairs together £550. Paint the kitchen £200. Paint the bathroom £350.", 0, "Hall and stairs together", "£550", [null, 20000, 35000]],
    ["Fit a door £90. Paint the hall £250. Paint the stairs £300. Hall and stairs together, £550.", 3, "Hall and stairs together", "£550", [9000, 25000, 30000, null]],
    ["Fit two doors at £100 each. Paint the kitchen £350. Windows and gates together five hundred and fifty pounds.", 2, "Windows and gates together", "five hundred and fifty pounds", [10000, 35000, null]],
  ] as const)("keeps the named row and asks once: %s", async (text, index, name, amount, prices) => {
    const proposal = await extractCaptureFixture(sourceId, text, "sq-34");
    const reader = readSpokenJob(sourceId, text);
    for (const output of [proposal, reader]) {
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual(prices);
      const description = output.lines[index]!.description;
      expect(description.value).toBe(name);
      expect(description.provenance).toMatchObject({ kind: "extracted", span: { start: text.indexOf(name), end: text.indexOf(name) + name.length } });
      expect(output.wholeJobPrice?.pence).toBeUndefined();
      const asked = output.questions.map(q => "text" in q ? q.text : q.question.value).filter(q => q.includes(amount));
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain(name);
      expect(asked[0]).toMatch(/total.*price for this work\?/u);
    }
    expect(reader.lines[index]!.priceBasis).toBe("none");
    expect(reader.questions).toContainEqual({ lineIndex: index, text: expect.stringContaining(amount) });
    expect(reader.areaPrices).toEqual([]);
  });

  it("keeps repeated mentions separate and does not count an open row in the next sum", async () => {
    const text = "Paint kitchen £200. Paint bathroom £350. Hall and stairs together £550. Hall and stairs together £550.";
    for (const output of [await extractCaptureFixture(sourceId, text, "sq-34"), readSpokenJob(sourceId, text)]) {
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual([20000, 35000, null, null]);
      const asks = output.questions.map(q => "text" in q ? q.text : q.question.value).filter(q => q.includes("£550"));
      expect(asks).toHaveLength(2);
      expect(new Set(asks).size).toBe(2);
    }
  });

  it.each([
    ["Paint kitchen £200. Paint bathroom £350. Hall and stairs together £550.01.", [20000, 35000, 55001]],
    ["Paint kitchen £550. Hall and stairs together £550.", [55000, 55000]],
    ["Paint kitchen £200. Hall and stairs together £550. Paint bathroom £350.", [20000, 55000, 35000]],
  ] as const)("requires at least two matching rows on the same side: %s", async (text, prices) => {
    for (const output of [await extractCaptureFixture(sourceId, text, "sq-34"), readSpokenJob(sourceId, text)])
      expect(output.lines.map(line => line.unitPricePence.value)).toEqual(prices);
  });
});
