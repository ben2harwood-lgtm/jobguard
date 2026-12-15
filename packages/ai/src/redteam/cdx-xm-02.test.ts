import { describe, expect, it } from "vitest";
import { amountAccounting } from "./amount-accounting.js";
import { readers } from "./no-punctuation.js";

describe.each(Object.entries(readers))("XM-02 %s", (_name, read) => {
  it.each([
    ["taps are free of charge, £50", []],
    ["throw in the seat, £30", []],
    ["Fit the basin for £120. Taps are free of charge, £50.", [12000]],
    ["Fit the basin for £120. Taps are free of charge at £50.", [12000]],
    ["Fit the basin for £120. Taps £50 but they're free of charge.", [12000]],
    ["Fit the basin for £120. Taps are on the house, £50.", [12000]],
    ["Fit the basin for £120. Taps £50, on the house.", [12000]],
    ["Fit the basin for £120. Taps £50, free of charge.", [12000]],
    ["Fit the basin for £120. Throw in the seat, £30.", [12000]],
    ["Fit the basin for £120. I'll throw that in, £30.", [12000]],
    ["Fit the basin for £120. Seat £30, but I'll throw that in.", [12000]],
    ["Fit the basin for £120. Customer’s supplying the taps, £50.", [12000]],
    ["Fit the basin for £120. Taps £50, customer's supplying them.", [12000]],
    ["Fit the basin for £120. Taps £50, but the customer's supplying.", [12000]],
    ["Fit the basin for £120. Taps, customer's supplying, £50.", [12000]],
    ["The tap cost me £80, fit it for £60.", [6000]],
    ["The tap cost me eighty pounds, fit it for sixty pounds.", [6000]],
    ["Fit the basin for £120. Taps £80, cost me that.", [12000]],
    ["Fit the basin for £120. Taps £80, that's what they cost me.", [12000]],
    ["fit the basin £120 I'm not charging for that", []],
    ["taps are £50 not charging for those fit the waste for £30", [3000]],
    ["taps are £50 customer's supplying those fit the waste for £30", [3000]],
    ["Fit the basin for £120. Taps are £50 I'm not charging for those.", [12000]],
    ["Fit the basin for £120. Taps I'm not charging for, £50.", [12000]],
    ["Fit the basin for £120. Taps, not charging, £50.", [12000]],
  ] as const)("asks about just the disputed price in %s", (text, kept) => {
    const output = read(text);
    expect(output.lines.map(line => line.unitPricePence.value).filter(price => price !== null)).toEqual(kept);
    expect(output.wholeJobPrice ?? null).toBeNull();
    if ("areaPrices" in output) expect(output.areaPrices).toEqual([]);
    expect(amountAccounting(output, text)).toMatchObject({ open: 1, issues: [] });
  });

  it("keeps only the later occurrence of the same price", () => {
    const text = "Fit the basin for £120. Taps are free of charge, £50. Fit the waste for £50.";
    const output = read(text);
    expect(output.lines.map(line => line.unitPricePence.value)).toEqual([12000, null, 5000]);
    expect(amountAccounting(output, text).issues).toEqual([]);
  });

  it.each([
    "Fit the Screwfix tap at £60",
    "Fit the tap for £60, customer's supplying it.",
    "Fit the tap for £60, I'll throw in the seat.",
  ])("keeps the fitting price in %s", text => {
    expect(read(text).lines.map(line => line.unitPricePence.value)).toEqual([6000]);
  });
});
