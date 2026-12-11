import { describe, expect, it } from "vitest";
import { loadSqSt, wrongFigures } from "./sq-st-regression.js";

// SQ-ST-07 (8 Dec cross-model stress test): 12,365 new Sonnet-written spoken quotes on v2/main 2c8fcf20; a separate
// Sonnet judge confirmed 186 as wrong money; the 146 here save a figure outside the answer key. They are open findings: each must still save a figure outside its
// answer key until a fix lands, and then flips to pass. Families: each-price saved as the line total, past or
// already-charged work saved as a row, undecided options saved as fixed, supplier cost or minimum charge saved as
// the price, a total saved as an extra row, merged rows, and corrections not followed.
const cases = loadSqSt("SQ-ST-07-cross-model.v1.json");

describe("SQ-ST-07 cross-model stress findings", () => {
  it.each(cases.map(item => [item.id, item] as const))("%s", async (_id, item) => {
    const wrong = await wrongFigures(item);
    if (item.status === "open-finding") expect(wrong, `${item.id} now passes: change its status to pass`).not.toEqual([]);
    else expect(wrong).toEqual([]);
  });
});
