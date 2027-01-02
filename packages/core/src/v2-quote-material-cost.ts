import { money } from "./money.js";
import { priceFromBook, priceBookRateV1, sellPencePerUnit, type PriceBookRate } from "./price-book.js";
import { calculateNetLine, parseQuantity } from "./quantity.js";

/** An included line of the exact accepted quote revision whose price came from the price book. */
export type AcceptedBookLine = {
  quoteLineId: string;
  scopeItemId: string;
  description: string;
  quantity: string | null;
  unit: string | null;
  trade: string;
  /** The sell price the customer accepted, markup included. */
  unitRatePence: number;
};

export type QuoteMaterialCost =
  | { status: "costed"; quoteLineId: string; scopeItemId: string; rateId: string; rateRevision: number; name: string;
      costPencePerUnit: number; sellPencePerUnit: number; quantity: string; unit: string | null; costPence: string }
  | { status: "unknown"; quoteLineId: string; scopeItemId: string;
      reason: "no_single_rate" | "not_material" | "price_differs" | "no_quantity" | "cost_ambiguous" };

/**
 * The cost behind each accepted price-book line. The line kept only its sell price, so the rate is found again in the
 * book as it stood when the revision was made, and is taken only when exactly one rate fits, it is a material, and its
 * sell price is the accepted price to the penny. Anything else is "unknown": never a guessed cost.
 *
 * The line doesn't record which revision of the rate filled it, and it may have been filled before a later book change
 * that kept the sell price but moved the cost (£10 + 20% and £8 + 50% both sell at £12), or a rate retired and replaced
 * by another at the same sell price. So `history` holds every revision of the book up to the save; if any revision of
 * any rate that fits the line sold at the accepted price from a different cost, the line is "cost_ambiguous".
 */
export function quoteMaterialCosts(lines: readonly AcceptedBookLine[], bookAsOf: readonly PriceBookRate[],
  history: readonly PriceBookRate[] = bookAsOf): QuoteMaterialCost[] {
  const book = bookAsOf.map(rate => priceBookRateV1.parse(rate));
  const revisions = history.map(rate => priceBookRateV1.parse(rate));
  const byId = new Map(book.map(rate => [rate.rateId, rate]));
  const priced = priceFromBook(lines.map(line => ({ description: line.description, unit: line.unit, trade: line.trade,
    unitPricePence: null, quantity: line.quantity })), book);
  return lines.map((line, index): QuoteMaterialCost => {
    const { quoteLineId, scopeItemId } = line;
    const answer = priced[index]!;
    if (answer.source !== "price_book") return { status: "unknown", quoteLineId, scopeItemId, reason: "no_single_rate" };
    const rate = byId.get(answer.rate.rateId)!;
    const sell = answer.unitPricePence;
    // Any revision of any rate (this one, or one since retired or replaced) that would have filled this line on its own
    // at the accepted price.
    const input = { description: line.description, unit: line.unit, trade: line.trade, unitPricePence: null, quantity: line.quantity };
    const fitsAtAccepted = (earlier: PriceBookRate) => sellPencePerUnit(earlier) === line.unitRatePence
      && priceFromBook([input], [earlier])[0]!.source === "price_book";
    if (rate.kind !== "material") {
      // Codex round 4 P1: "not a material" leaves the line out of the total, so it is said only when the line's provenance
      // is certain: the non-material rate sells at the accepted price and no material ever filled it at that price.
      // Otherwise the cost is unknown, never £0.00.
      if (sell !== line.unitRatePence) return { status: "unknown", quoteLineId, scopeItemId, reason: "price_differs" };
      if (revisions.some(earlier => earlier.kind === "material" && fitsAtAccepted(earlier))) {
        return { status: "unknown", quoteLineId, scopeItemId, reason: "cost_ambiguous" };
      }
      return { status: "unknown", quoteLineId, scopeItemId, reason: "not_material" };
    }
    if (sell !== line.unitRatePence) return { status: "unknown", quoteLineId, scopeItemId, reason: "price_differs" };
    if (line.quantity === null) return { status: "unknown", quoteLineId, scopeItemId, reason: "no_quantity" };
    // Any such revision from another cost or as something other than a material makes the cost unknown.
    if (revisions.some(earlier => (earlier.pencePerUnit !== rate.pencePerUnit || earlier.kind !== "material")
      && sellPencePerUnit(earlier) === sell && priceFromBook([input], [earlier])[0]!.source === "price_book")) {
      return { status: "unknown", quoteLineId, scopeItemId, reason: "cost_ambiguous" };
    }
    const costPence = String(calculateNetLine(parseQuantity(line.quantity), money(rate.pencePerUnit)).pence);
    return { status: "costed", quoteLineId, scopeItemId, rateId: rate.rateId, rateRevision: rate.revision, name: rate.name,
      costPencePerUnit: rate.pencePerUnit, sellPencePerUnit: sell, quantity: line.quantity, unit: line.unit, costPence };
  });
}
