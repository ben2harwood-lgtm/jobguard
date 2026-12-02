import { describe, expect, it } from "vitest";
import type { QuoteLine } from "@jobguard/core";
import { afterEdit, askedAs, bookFill, fillLands, fillNotice, fillRequest, linesToFill } from "./v2-price-book-fill-model";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const line = (n: number, changes: Partial<QuoteLine> = {}): QuoteLine => ({ id: id(n), scopeItemId: id(100 + n), scopeRevisionId: id(200 + n),
  description: `Line ${n}`, origin: "captured", included: true, exclusionReason: null, quantity: "1", unit: "each", unitRatePence: null,
  discountPercent: "0", taxTreatment: "standard_rate_20", rateProvenance: null, category: "Electrics", region: null, ...changes });

describe("V2-Q93 price-book fill", () => {
  it("asks only about included lines with no price, and never re-prices a said or typed price", () => {
    const lines = [line(1), line(2, { unitRatePence: 7_000, rateProvenance: "entered" }), line(3, { included: false, exclusionReason: "Not this time" }),
      line(4, { category: null })];
    expect(linesToFill(lines).map(item => item.id)).toEqual([id(1), id(4)]);
    expect(fillRequest(lines)).toEqual({ version: "price-book-price.v1", lines: [
      { description: "Line 1", unit: "each", trade: "Electrics", unitPricePence: null, quantity: "1" },
      { description: "Line 4", unit: "each", trade: "", unitPricePence: null, quantity: "1" }] });
  });

  it("fills book prices only, leaves the rest open, and refuses an answer for other lines", () => {
    const lines = [line(1), line(2), line(3, { unitRatePence: 100, rateProvenance: "entered" })];
    const fill = bookFill(lines, [
      { source: "price_book", unitPricePence: 6_500, rate: { rateId: id(9), revision: 2, name: "Double socket" } },
      { source: "needs_price", unitPricePence: null, reason: "two_rates_fit" }]);
    expect(fill).toEqual({ prices: [{ id: id(1), unitRatePence: 6_500, name: "Double socket", asked: askedAs(lines[0]!) }], open: 1 });
    expect(fillNotice(fill)).toBe("1 price filled from your price book. Check each one, then save. 1 line still needs a price.");
    expect(fillNotice({ prices: [], open: 2 })).toBe("Your price book has no single rate for these lines. Enter the prices below.");
    expect(() => bookFill(lines, [])).toThrow(RangeError);
  });
  it("a book price lands only on a line that is unchanged since it was asked (pre-review P2)", () => {
    const asked = line(1, { description: "Fit 3 panel doors", quantity: "3" });
    const price = { asked: askedAs(asked) };
    expect(fillLands(asked, price)).toBe(true);
    for (const changes of [{ quantity: "1" }, { description: "Fit 3 panel door" }, { unit: "m" }, { category: "Carpentry" },
      { included: false, exclusionReason: "Not this time" }, { unitRatePence: 100, rateProvenance: "entered" as const }]) {
      expect(fillLands({ ...asked, ...changes }, price)).toBe(false);
    }
  });

  it("changing what a book price was for clears it, so the line needs a price again (pre-review P2)", () => {
    const filled = line(1, { unitRatePence: 6_500, rateProvenance: "price_book" });
    for (const patch of [{ quantity: "2" }, { unit: "m" }, { description: "Fit a socket" }, { category: "Plumbing" }]) {
      expect(afterEdit(filled, patch)).toEqual({ ...patch, unitRatePence: null, rateProvenance: null });
    }
    // The same value, a typed price, a discount, or a line not priced from the book are left as they are.
    for (const patch of [{ quantity: "1" }, { unitRatePence: 7_000, rateProvenance: "entered" as const }, { discountPercent: "10" }]) {
      expect(afterEdit(filled, patch)).toEqual(patch);
    }
    expect(afterEdit(line(1, { unitRatePence: 7_000, rateProvenance: "entered" }), { quantity: "2" })).toEqual({ quantity: "2" });
  });
});
