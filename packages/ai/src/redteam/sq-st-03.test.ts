import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { loadSqSt, wrongFigures } from "./sq-st-regression.js";

// SQ-ST-03 (7 Dec stress test, app_wrong-f2): "allow a provisional sum of £500 for any rotten joists", "PC sum £1,200 for
// the appliances", "a ballpark of eighty quid", "£900, or maybe £1,100, depends on the scaffold", "two to three hundred
// quid", "shouldn't be more than £180": an allowance, estimate or range is never saved as a fixed price.
const sourceId = "00000000-0000-4000-8000-000000000001";
const cases = loadSqSt("SQ-ST-03-allowances-and-ranges.v1.json");

describe("SQ-ST-03 an allowance, estimate or range is never a fixed price", () => {
  it.each(cases.map(item => [item.id, item] as const))("%s", async (_id, item) => {
    const wrong = await wrongFigures(item);
    if (item.status === "open-finding") expect(wrong, `${item.id} now passes: change its status to pass`).not.toEqual([]);
    else expect(wrong).toEqual([]);
  });
});

const read = async (text: string) => {
  const proposal = await extractCaptureFixture(sourceId, text, "sq-st-03");
  const reader = readSpokenJob(sourceId, text);
  return [{ prices: proposal.lines.map(line => line.unitPricePence.value), questions: proposal.questions.map(item => item.question.value) },
    { prices: reader.lines.map(line => line.unitPricePence.value), questions: reader.questions.map(item => item.text) }];
};

describe("SQ-ST-03 hand cases", () => {
  it("SQ-26 asks about a bare provisional sum instead of fixing the price", async () => {
    for (const output of await read("Paint the gate, provisional sum, 300.")) {
      expect(output.prices).toEqual([null]);
      expect(output.questions.join("\n")).toMatch(/provisional sum, 300/iu);
    }
  });

  it("SQ-26 keeps an unqualified bare price on the next job", () => {
    const reader = readSpokenJob(sourceId, "Paint the gate, provisional sum, 300. Fit the fence, 300.");
    expect(reader.lines.map(line => line.unitPricePence.value)).toEqual([null, 30000]);
    expect(reader.lines[0]!.priceBasis).toBe("none");
    expect(reader.lines[0]!.description.value).toMatch(/paint the gate/iu);
    expect(reader.questions).toContainEqual(expect.objectContaining({
      lineIndex: 0, text: expect.stringContaining("allowance, estimate or range"),
    }));
  });

  it.each([
    ["Strip and re-felt the garage roof, £2,350. I'll put in a provisional sum of £600 for any rotten decking we find. Replace the fascia boards, £420.", 60000, [235000, 42000]],
    ["Fit the units £1,800. PC sum £1,200 for the appliances, which you're picking. Tiled splashback £240.", 120000, [180000, 24000]],
    ["Exterior, front of the house masonry paint, nine hundred pounds, or maybe one thousand one hundred, depends on the scaffold. Paint the front door, seventy pounds.", 90000, [7000]],
    // #1316 desktop P1: a named allowance binds to its clause's price however long the words between.
    ["Allow a provisional sum for replacing the rotten joists under the kitchen floor, £500. Paint the gate £70.", 50000, [7000]],
    // #1316 desktop r4 P1: an unresolved final price still asks ("£300, final price" asking is LATER, as before).
    ["Paint the gate for £300, final price will be confirmed after inspection. Fit the fence for £70.", 30000, [7000]],
    ["Between two and three hundred pounds to paint the hall. Fit the gate £70.", 20000, [7000]],
    // #1316 desktop r2 P1: a trailing named allowance after a short connector.
    ["Paint the gate for £300, as a provisional sum. Fit the fence for £70.", 30000, [7000]],
    // #1316 desktop r3 P1: the allowance's amount after character 300 of a long row.
    [`Fit the kitchen worktop, a provisional sum for ${"the solid oak worktop with mitred joints, undermount sink cut-out, hob cut-out and drainer grooves, ".repeat(3)}£500. Paint the gate £70.`, 50000, [7000]],
  ])("asks: %s", async (text, open, kept) => {
    for (const output of await read(text)) {
      expect(output.prices).not.toContain(open);
      for (const value of kept) expect(output.prices).toContain(value);
      expect(output.questions.join("\n")).toMatch(/allowance, estimate or range|price/u);
      for (const question of output.questions) expect(question.length).toBeLessThanOrEqual(500);
    }
  });
  it.each([
    // A rough count, "up to the ceiling", "varnish", "between the rafters" and an allowance for other money keep the price.
    ["Replace about twenty slates, two hundred quid for that. Repoint the chimney, £450.", [20000, 45000]],
    ["Tile the walls up to the ceiling, £1,250. Sand and varnish the treads, £390.", [125000, 39000]],
    ["Insulation between the rafters, nine hundred and sixty pounds. Fit the loft hatch, £180.", [96000, 18000]],
    // #1316 desktop P2: "between two windows" is a place, not a range.
    ["Paint the wall between two windows, £300. Fit the gate £70.", [30000, 7000]],
    // #1316 desktop r2 P2: a range of coats is not a money range.
    ["Paint the hall, between two and three coats, £300. Fit the gate £70.", [30000, 7000]],
    // #1316 desktop r3 P2: a minimum number of coats.
    ["Paint the hall, at least two coats, £300. Fit the gate £70.", [30000, 7000]],
    ["Paint the outside of the house, front and back, two thousand two hundred and fifty pounds, plus allow a hundred and twenty-five for timber repairs on the sills. Paint the gate, £60.", [225000]],
  ])("keeps: %s", async (text, kept) => {
    // Capture keeps them; Reader A already left some of these open before SQ-ST-03, which is unchanged.
    const [capture] = await read(text);
    for (const value of kept) expect(capture!.prices).toContain(value);
  });
});
