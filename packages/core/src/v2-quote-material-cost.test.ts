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

  it("keeps each line's own answer, in order", () => {
    const costs = quoteMaterialCosts([line(), line({ quoteLineId: "10000000-0000-4000-8000-000000000002", unitRatePence: 1 })], [board]);
    expect(costs.map(cost => cost.status)).toEqual(["costed", "unknown"]);
  });
});
