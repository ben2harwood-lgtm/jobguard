import { z } from "zod";
import { multiplyRatio } from "./rational.js";

/**
 * V2-Q92 price book: the builder's own rates fill in the unit price of a quote line.
 * The rule is deliberately plain. A price the builder said wins. Otherwise exactly one of the firm's rates must fit
 * the line, or the line stays open as "needs a price": a rate is never guessed, averaged or invented.
 */
export const PRICE_BOOK_VERSION = "price-book.v1" as const;

/** The same closed trade list as job-understanding.v1 (V2-SQ-C), so a rate keys on the trade the reader labels. */
export const PRICE_BOOK_TRADES = ["Strip-out", "Carpentry", "Kitchen fitting", "Plumbing", "Electrics", "Plastering", "Tiling",
  "Flooring", "Decorating", "Roofing", "Brickwork", "Groundworks", "Other"] as const;
export type PriceBookTrade = (typeof PRICE_BOOK_TRADES)[number];

/** Labour is a day or hour rate for a trade; an item is a fitted price per unit; a material is a cost price plus markup. */
export const PRICE_BOOK_KINDS = ["labour", "item", "material"] as const;
export type PriceBookKind = (typeof PRICE_BOOK_KINDS)[number];

/** £100,000 a unit and a 500% markup keep every sell price well inside a safe integer. */
export const PRICE_BOOK_MAX_PENCE = 10_000_000;
export const PRICE_BOOK_MAX_MARKUP_BASIS_POINTS = 50_000;

export const priceBookRateV1 = z.strictObject({
  rateId: z.uuid(),
  revision: z.number().int().min(1),
  kind: z.enum(PRICE_BOOK_KINDS),
  name: z.string().trim().min(1).max(100),
  trade: z.enum(PRICE_BOOK_TRADES),
  unit: z.string().trim().min(1).max(40),
  pencePerUnit: z.number().int().min(0).max(PRICE_BOOK_MAX_PENCE),
  markupBasisPoints: z.number().int().min(0).max(PRICE_BOOK_MAX_MARKUP_BASIS_POINTS),
}).refine(rate => rate.kind === "material" || rate.markupBasisPoints === 0, "Only a material carries a markup")
  .refine(rate => rate.kind !== "labour" || ["day", "hour"].includes(normalUnit(rate.unit)), "Labour is a day or hour rate");
export type PriceBookRate = z.infer<typeof priceBookRateV1>;

/** The plain values of one quote line; job-understanding.v1 lines map onto it field by field. */
export type PriceableLine = { description: string; unit: string | null; trade: string; unitPricePence: number | null };

export type PricedLine =
  | { source: "said"; unitPricePence: number }
  | { source: "price_book"; unitPricePence: number; rate: { rateId: string; revision: number; name: string } }
  | { source: "needs_price"; unitPricePence: null; reason: "no_rate" | "two_rates_fit" };

/** The sell price of one unit: a material's cost plus its markup, rounded half-even to the penny once (AGENTS.md §5.5). */
export function sellPencePerUnit(rate: PriceBookRate): number {
  const parsed = priceBookRateV1.parse(rate);
  return Number(multiplyRatio(BigInt(parsed.pencePerUnit), 10_000n + BigInt(parsed.markupBasisPoints), 10_000n, "half_even"));
}

const UNIT_ALIASES: Readonly<Record<string, string>> = {
  day: "day", days: "day", hour: "hour", hours: "hour", hr: "hour", hrs: "hour",
  m2: "m2", "m²": "m2", sqm: "m2", "sq m": "m2", "square metre": "m2", "square metres": "m2", "square meter": "m2", "square meters": "m2",
  m: "m", metre: "m", metres: "m", meter: "m", meters: "m", lm: "m", "linear metre": "m", "linear metres": "m",
  "linear meter": "m", "linear meters": "m",
  each: "each", item: "each", items: "each", no: "each", nr: "each", unit: "each", units: "each",
};
function normalUnit(unit: string | null): string {
  const plain = (unit ?? "").trim().toLowerCase().replace(/\s+/gu, " ");
  return UNIT_ALIASES[plain] ?? singular(plain);
}

/** A plain English plural to its singular: "sockets", "boxes", "brushes"; "glass" and "pipes" stay whole words. */
function singular(word: string): string {
  if (/(?:ss|us|is)$/u.test(word) || word.length < 4) return word;
  if (/(?:s|x|z|ch|sh)es$/u.test(word)) return word.slice(0, -2);
  return word.endsWith("s") ? word.slice(0, -1) : word;
}

const STOP_WORDS = new Set(["a", "an", "and", "the", "of", "to", "in", "on", "for", "with", "per", "new", "fit", "fitted", "supply"]);
/** Lower-case words with a plain plural dropped, so "sockets" meets "socket" and "radiators" meets "radiator". */
function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => !STOP_WORDS.has(word)).map(singular));
}

/**
 * How well a rate fits a line, or null when it does not. Trade must match. A labour rate fits a line of its trade
 * measured in its own unit (day or hour). An item or material fits only when every word of its name is in the
 * line's words and the units agree; a line without a unit fits an "each" rate.
 */
function fit(rate: PriceBookRate, line: PriceableLine, lineWords: Set<string>): number | null {
  if (rate.trade !== line.trade) return null;
  const lineUnit = normalUnit(line.unit), rateUnit = normalUnit(rate.unit);
  const named = [...words(rate.name)];
  const nameFits = named.length > 0 && named.every(word => lineWords.has(word));
  if (rate.kind === "labour") return lineUnit === rateUnit ? (nameFits ? named.length : 0) : null;
  if (!nameFits) return null;
  // "6 sockets" has unit "socket" or none; both meet a "Double socket, each" rate. Only the item's own noun counts:
  // "days" or "m" is a different unit even when the line also names the item.
  const unitFits = lineUnit === rateUnit || (rateUnit === "each" && (lineUnit === "" || lineUnit === "each" || named.includes(lineUnit)));
  return unitFits ? named.length : null;
}

/**
 * Fills each line's unit price. A said price is kept exactly. Otherwise the single best-fitting rate (the one whose
 * name has the most matching words) prices it; a tie, or no rate at all, leaves the line as "needs a price".
 */
export function priceFromBook(lines: readonly PriceableLine[], rates: readonly PriceBookRate[]): PricedLine[] {
  const book = rates.map(rate => priceBookRateV1.parse(rate));
  const ids = new Set(book.map(rate => rate.rateId));
  if (ids.size !== book.length) throw new RangeError("Each rate appears once, at its current revision");
  return lines.map((line): PricedLine => {
    if (line.unitPricePence !== null) {
      if (!Number.isSafeInteger(line.unitPricePence) || line.unitPricePence < 0) throw new RangeError("A said price is whole, non-negative pence");
      return { source: "said", unitPricePence: line.unitPricePence };
    }
    const lineWords = words(line.description);
    const scored = book.flatMap(rate => { const score = fit(rate, line, lineWords); return score === null ? [] : [{ rate, score }]; });
    if (scored.length === 0) return { source: "needs_price", unitPricePence: null, reason: "no_rate" };
    const best = Math.max(...scored.map(item => item.score));
    const top = scored.filter(item => item.score === best);
    if (top.length > 1) return { source: "needs_price", unitPricePence: null, reason: "two_rates_fit" };
    const { rate } = top[0]!;
    return { source: "price_book", unitPricePence: sellPencePerUnit(rate), rate: { rateId: rate.rateId, revision: rate.revision, name: rate.name } };
  });
}
