import { describe, expect, it } from "vitest";
import { loadSqSt, wrongFigures } from "./sq-st-regression.js";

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
