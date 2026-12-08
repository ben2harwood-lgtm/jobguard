import { describe, expect, it } from "vitest";
import { extractCaptureFixture } from "../capture.js";
import { readSpokenJob } from "../context-reader.js";

// Second #1338 review: a price said with what it leaves out in the same sentence ("the toilet's not included") keeps
// the price, and both readers ask what the stated amount covers; Reader A used to keep it with no question.
const sourceId = "00000000-0000-4000-8000-000000000001";
describe("a stated amount that leaves something out is asked about in both readers", () => {
  it.each(["Fit new toilet £150, the toilet's not included.", "Fit the basin £200, taps extra.", "Fit the basin £200, taps not included.", "Fit the door £300, handles on top."])("%s", async text => {
    const asks = /confirm what the stated amount includes/u;
    expect((await extractCaptureFixture(sourceId, text, "left-out")).questions.map(item => item.question.value).join("\n")).toMatch(asks);
    expect(readSpokenJob(sourceId, text).questions.map(item => item.text).join("\n")).toMatch(asks);
  });
});

// Second #1338 review: "knock a hunner off" is a discount like "a hundred".
describe("the dialect 'a hunner off' is read as a discount", () => {
  it("whole quote: prices kept, discount asked", async () => {
    const text = "Fit the door £300. Fit the window £500. I'll knock a hunner off.";
    expect((await extractCaptureFixture(sourceId, text, "hunner")).questions.map(item => item.question.value).join("\n")).toMatch(/add the discount/u);
    expect(readSpokenJob(sourceId, text).questions.map(item => item.text).join("\n")).toMatch(/add the discount/u);
  });
  it("named row: that row opens", async () => {
    const text = "Fit the door £300. Fit the window £500. I'll knock a hunner off the door.";
    expect((await extractCaptureFixture(sourceId, text, "hunner")).lines.slice(0, 2).map(line => line.unitPricePence.value)).toEqual([null, 50000]);
    expect(readSpokenJob(sourceId, text).lines.slice(0, 2).map(line => line.unitPricePence.value)).toEqual([null, 50000]);
  });
});
