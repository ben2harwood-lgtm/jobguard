import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";
import { loadSqSt, wrongFigures } from "./sq-st-regression.js";

// SQ-ST-04 (7 Dec stress test, app_wrong-f5): a discount said for one row ("£20 off the tiling", "half price on the gate")
// leaves that row open with a question; a discount on the whole quote keeps the prices and asks.
const cases = loadSqSt("SQ-ST-04-discounts.v1.json");

describe("SQ-ST-04 a discounted row never keeps its pre-discount price", () => {
  it.each(cases.map(item => [item.id, item] as const))("%s", async (_id, item) => {
    const wrong = await wrongFigures(item);
    if (item.status === "open-finding") expect(wrong, `${item.id} now passes: change its status to pass`).not.toEqual([]);
    else expect(wrong).toEqual([]);
  });
});

// #1310 desktop P1-1: the discount goes to the row it names in full; unaffected rows keep their prices.
describe("SQ-ST-04 the discounted row is the one named", () => {
  const sourceId = "00000000-0000-4000-8000-000000000001";
  it.each([
    // The discount clause itself stays an open row, as before this change.
    ["Fit front door £100. Fit back door £200. Knock £10 off the front door.", [null, 20000, null]],
    ["Fit back door £200. Fit front door £100. Knock £10 off the front door.", [20000, null, null]],
    ["Fit front door £100. Fit back door £200. Knock £10 off the back door.", [10000, null, null]],
    ["Fit new toilet £380. Fit basin £150. I'll knock fifty off the toilet.", [null, 15000, null]],
    // #1310 desktop round 2: a longer name, and the same description said in two rooms.
    ["Fit front bedroom window £100. Fit front bedroom door £200. Knock £10 off the front bedroom window.", [null, 20000, null]],
    ["Fit front bedroom window £100. Fit front bedroom door £200. Knock £10 off the front bedroom door.", [10000, null, null]],
    // #1310 desktop round 3: decimal discounts and prices are one sentence.
    ["Fit front door £100. Fit window £200. Knock £10.50 off the front door.", [null, 20000, null]],
    ["Fit front door £100.50. Fit window £200. Knock £10 off the front door.", [null, 20000, null]],
    // The same description said in two rooms: the discount goes to the one said last before it.
    ["Kitchen. Fit door £100. Bathroom. Fit door £200. Knock £10 off the door.", [10000, null, null]],
  ])("%s", async (text, prices) => {
    const proposal = await extractCaptureFixture(sourceId, text, "sq-st-04-named");
    const reader = readSpokenJob(sourceId, text);
    expect(proposal.lines.map(line => line.unitPricePence.value)).toEqual(prices);
    expect(reader.lines.map(line => line.unitPricePence.value)).toEqual(prices);
    expect(proposal.questions.map(item => item.question.value).join("\n")).toMatch(/after the discount/u);
    expect(reader.questions.map(item => item.text).join("\n")).toMatch(/after the discount/u);
  });
});
