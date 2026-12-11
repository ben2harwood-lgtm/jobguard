import { describe, expect, it } from "vitest";
import type { PriceBookRate } from "./price-book.js";
import { quoteMaterialCosts, type AcceptedBookLine } from "./v2-quote-material-cost.js";

const board: PriceBookRate = { rateId: "00000000-0000-4000-8000-000000000001", revision: 2, kind: "material",
  name: "Plasterboard sheet", trade: "Plastering", unit: "sheet", pencePerUnit: 1_099, markupBasisPoints: 1_500 };
const fitted: PriceBookRate = { rateId: "00000000-0000-4000-8000-000000000002", revision: 1, kind: "item",
  name: "Double socket", trade: "Electrics", unit: "each", pencePerUnit: 6_500, markupBasisPoints: 0 };
const line = (changes: Partial<AcceptedBookLine> = {}): AcceptedBookLine => ({
  quoteLineId: "10000000-0000-4000-8000-000000000001", scopeItemId: "20000000-0000-4000-8000-000000000001",
  description: "Supply plasterboard sheets", quantity: "12", unit: "sheets", trade: "Plastering", unitRatePence: 1_264, ...changes,
});

describe("V2-DF-5 cost behind an accepted price-book material line", () => {
  it("finds the one material rate whose sell price is the accepted price, and costs the quantity to the penny", () => {
    expect(quoteMaterialCosts([line()], [board, fitted])).toEqual([{ status: "costed", quoteLineId: line().quoteLineId,
      scopeItemId: line().scopeItemId, rateId: board.rateId, rateRevision: 2, name: "Plasterboard sheet",
      costPencePerUnit: 1_099, sellPencePerUnit: 1_264, quantity: "12", unit: "sheets", costPence: "13188" }]);
    // 2.5 sheets at 10.99 is 27.475, rounded half-even once.
    expect(quoteMaterialCosts([line({ quantity: "2.5" })], [board])[0]).toEqual(expect.objectContaining({ costPence: "2748" }));
  });

  it("never guesses a cost", () => {
    // The book changed between the fill and the accepted revision: the price is not the one accepted.
    expect(quoteMaterialCosts([line({ unitRatePence: 1_300 })], [board])[0]).toEqual(expect.objectContaining({ status: "unknown", reason: "price_differs" }));
    // No rate fits now, or two do.
    expect(quoteMaterialCosts([line()], [])[0]).toEqual(expect.objectContaining({ status: "unknown", reason: "no_single_rate" }));
    const twin = { ...board, rateId: "00000000-0000-4000-8000-000000000003" };
    expect(quoteMaterialCosts([line()], [board, twin])[0]).toEqual(expect.objectContaining({ status: "unknown", reason: "no_single_rate" }));
    // A fitted item is a price, not a material cost.
    expect(quoteMaterialCosts([line({ description: "Supply and fit double sockets", trade: "Electrics", unit: "each",
      unitRatePence: 6_500 })], [fitted])[0]).toEqual(expect.objectContaining({ status: "unknown", reason: "not_material" }));
    expect(quoteMaterialCosts([line({ quantity: null })], [board])[0]).toEqual(expect.objectContaining({ status: "unknown", reason: "no_quantity" }));
  });

  it("never takes a later cost for an unchanged sell price: a line filled at £10 + 20% stays unknown after a change to £8 + 50%", () => {
    const before = { ...board, revision: 1, pencePerUnit: 1_000, markupBasisPoints: 2_000 };
    const after = { ...board, revision: 2, pencePerUnit: 800, markupBasisPoints: 5_000 };
    const twelve = line({ unitRatePence: 1_200 });
    expect(quoteMaterialCosts([twelve], [after], [before, after])[0]).toEqual(expect.objectContaining({ status: "unknown", reason: "cost_ambiguous" }));
    // With no earlier revision that sold at £12, or one at the same cost, the cost is known.
    expect(quoteMaterialCosts([twelve], [after], [after])[0]).toEqual(expect.objectContaining({ status: "costed", costPencePerUnit: 800 }));
    const sameCost = { ...after, revision: 1 };
    expect(quoteMaterialCosts([twelve], [after], [sameCost, after])[0]).toEqual(expect.objectContaining({ status: "costed", costPencePerUnit: 800 }));
    // An earlier revision at a different sell price could not have filled a £12 line.
    const dearer = { ...board, revision: 1, pencePerUnit: 1_000, markupBasisPoints: 3_000 };
    expect(quoteMaterialCosts([twelve], [after], [dearer, after])[0]).toEqual(expect.objectContaining({ status: "costed", costPencePerUnit: 800 }));
  });

  it("never takes a replacement rate's cost: rate A at £10 + 20% retired and replaced by rate B at £8 + 50% stays unknown", () => {
    const a = { ...board, revision: 1, pencePerUnit: 1_000, markupBasisPoints: 2_000 };
    const b = { ...board, rateId: "00000000-0000-4000-8000-000000000009", revision: 1, pencePerUnit: 800, markupBasisPoints: 5_000 };
    const twelve = line({ unitRatePence: 1_200 });
    expect(quoteMaterialCosts([twelve], [b], [a, b])[0]).toEqual(expect.objectContaining({ status: "unknown", reason: "cost_ambiguous" }));
    // A retired rate that doesn't fit the line, or sold at another price, could not have filled it.
    const other = { ...a, name: "Oak door", unit: "each" };
    expect(quoteMaterialCosts([twelve], [b], [other, b])[0]).toEqual(expect.objectContaining({ status: "costed", costPencePerUnit: 800 }));
  });

  it("keeps each line's own answer, in order", () => {
    const costs = quoteMaterialCosts([line(), line({ quoteLineId: "10000000-0000-4000-8000-000000000002", unitRatePence: 1 })], [board]);
    expect(costs.map(cost => cost.status)).toEqual(["costed", "unknown"]);
  });
});
