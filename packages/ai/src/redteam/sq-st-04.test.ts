import { describe, expect, it } from "vitest";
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
