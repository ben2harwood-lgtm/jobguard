import type { PricedLine, QuoteLine } from "@jobguard/core";

/** The quote lines the price book is asked about: included, with no price yet. A said or typed price is never re-priced. */
export function linesToFill(lines: readonly QuoteLine[]): QuoteLine[] {
  return lines.filter(line => line.included && line.unitRatePence === null);
}

export function fillRequest(lines: readonly QuoteLine[]) {
  return { version: "price-book-price.v1" as const, lines: linesToFill(lines).map(line => ({
    description: line.description, unit: line.unit, trade: line.category ?? "", unitPricePence: null, quantity: line.quantity })) };
}

export type BookFill = { prices: Array<{ id: string; unitRatePence: number; name: string; asked: string }>; open: number };

/** What a line was priced as: a book price only lands on a line that still reads the same when the answer arrives. */
export function askedAs(line: QuoteLine): string {
  return JSON.stringify([line.description, line.quantity, line.unit, line.category ?? "", line.included]);
}

/** Whether a filled price may land on the line as it is now: still unpriced and unchanged since it was asked. */
export function fillLands(line: QuoteLine, price: { asked: string }): boolean {
  return line.unitRatePence === null && askedAs(line) === price.asked;
}

/** A book price no longer describes a line whose wording, quantity, unit or trade changed: the line needs a price again. */
export function afterEdit(line: QuoteLine, patch: Partial<QuoteLine>): Partial<QuoteLine> {
  const changesWhatWasPriced = (["description", "quantity", "unit", "category"] as const).some(key => key in patch && patch[key] !== line[key]);
  return line.rateProvenance === "price_book" && !("unitRatePence" in patch) && changesWhatWasPriced
    ? { ...patch, unitRatePence: null, rateProvenance: null } : patch;
}

/**
 * Pairs each priced answer with the line it was asked for. Only a price_book answer fills a line; a line the book
 * cannot price stays open for the builder. The answer must cover exactly the lines asked, in order.
 */
export function bookFill(lines: readonly QuoteLine[], priced: readonly PricedLine[]): BookFill {
  const asked = linesToFill(lines);
  if (priced.length !== asked.length) throw new RangeError("The price book answered a different set of lines");
  const prices: BookFill["prices"] = [];
  asked.forEach((line, index) => {
    const answer = priced[index]!;
    if (answer.source === "price_book") prices.push({ id: line.id, unitRatePence: answer.unitPricePence, name: answer.rate.name, asked: askedAs(line) });
  });
  return { prices, open: asked.length - prices.length };
}

export function fillNotice(fill: BookFill): string {
  const filled = fill.prices.length === 1 ? "1 price" : `${fill.prices.length} prices`;
  const open = fill.open === 0 ? "" : ` ${fill.open === 1 ? "1 line still needs" : `${fill.open} lines still need`} a price.`;
  return fill.prices.length === 0
    ? `Your price book has no single rate for ${fill.open === 1 ? "this line" : "these lines"}. Enter the prices below.`
    : `${filled} filled from your price book. Check each one, then save.${open}`;
}
