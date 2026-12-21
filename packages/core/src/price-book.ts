import { z } from "zod";
import { multiplyRatio } from "./rational.js";

/**
 * V2-Q92 price book: the builder's own rates fill in the unit price of a quote line.
 * The rule is deliberately plain. A price the builder said wins. Otherwise exactly one of the firm's rates must fit
 * the line, or the line stays open as "needs a price": a rate is never guessed, averaged or invented.
 * Every price here is net of VAT, in whole pence: the book adds no VAT, and the quote applies its own tax policy (§5.5).
 */
export const PRICE_BOOK_VERSION = "price-book.v1" as const;

/** The same closed trade list as job-understanding.v1 (V2-SQ-C), so a rate keys on the trade the reader labels. */
export const PRICE_BOOK_TRADES = ["Strip-out", "Carpentry", "Kitchen fitting", "Plumbing", "Electrics", "Plastering", "Tiling",
  "Flooring", "Decorating", "Roofing", "Brickwork", "Groundworks", "Other"] as const;
export type PriceBookTrade = (typeof PRICE_BOOK_TRADES)[number];

/** Labour is a day or hour rate for a trade; an item is a fitted price per unit; a material is a cost price plus markup. */
export const PRICE_BOOK_KINDS = ["labour", "item", "material"] as const;
export type PriceBookKind = (typeof PRICE_BOOK_KINDS)[number];

/** At least 1p (a 0p rate would quietly price a line at £0.00), at most £100,000 a unit; with a 500% markup every sell
 * price stays well inside a safe integer. */
export const PRICE_BOOK_MAX_PENCE = 10_000_000;
export const PRICE_BOOK_MAX_MARKUP_BASIS_POINTS = 50_000;

export const priceBookRateV1 = z.strictObject({
  rateId: z.uuid(),
  revision: z.number().int().min(1),
  kind: z.enum(PRICE_BOOK_KINDS),
  name: z.string().trim().min(1).max(100),
  trade: z.enum(PRICE_BOOK_TRADES),
  unit: z.string().trim().min(1).max(40),
  pencePerUnit: z.number().int().min(1).max(PRICE_BOOK_MAX_PENCE),
  markupBasisPoints: z.number().int().min(0).max(PRICE_BOOK_MAX_MARKUP_BASIS_POINTS),
}).refine(rate => rate.kind === "material" || rate.markupBasisPoints === 0, "Only a material carries a markup")
  .refine(rate => rate.kind !== "labour" || ["day", "hour"].includes(normalUnit(rate.unit)), "Labour is a day or hour rate");
export type PriceBookRate = z.infer<typeof priceBookRateV1>;

/** The plain values of one quote line; job-understanding.v1 lines map onto it field by field. */
export const priceableLineV1 = z.strictObject({ description: z.string().max(500), unit: z.string().max(40).nullable(), trade: z.string().max(40),
  unitPricePence: z.number().int().min(0).nullable(),
  // V2-Q93: the line's own quantity, when the caller has one. When it is sent, a number in front of the name prices
  // the line only if it is that quantity ("Fit 3 panel doors" with quantity 1 is one three-panel door).
  quantity: z.string().max(40).nullable().optional() });
export type PriceableLine = z.infer<typeof priceableLineV1>;

export type PricedLine =
  | { source: "said"; unitPricePence: number }
  | { source: "price_book"; unitPricePence: number; rate: { rateId: string; revision: number; name: string } }
  | { source: "needs_price"; unitPricePence: null; reason: "no_rate" | "two_rates_fit" | "several_items" };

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
  // A code such as "FD30S" is a different product from "FD30", not its plural.
  if (/(?:ss|us|is)$/u.test(word) || word.length < 4 || /\p{N}/u.test(word)) return word;
  if (/(?:s|x|z|ch|sh)es$/u.test(word)) return word.slice(0, -2);
  return word.endsWith("s") ? word.slice(0, -1) : word;
}

const STOP_WORDS = new Set(["a", "an", "and", "the", "of", "to", "in", "on", "for", "with", "per", "new", "fit", "fitted", "supply",
  "at", "by", "from", "into", "over", "along", "around", "each", "x", "all", "both"]);
/** Words that name a labour rate's unit, not its work: "Plastering day" is matched on "plastering". */
const LABOUR_UNIT_WORDS = new Set(["day", "hour", "hr", "rate", "daily", "hourly"]);
/** Lower-case words with a plain plural dropped, so "sockets" meets "socket" and "radiators" meets "radiator". */
function words(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => !STOP_WORDS.has(word)).map(singular));
}
/** The line as an ordered list, with punctuation kept as a break, for the head-noun check. */
function tokens(text: string, dropPlurals = true): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) ?? [])
    .map(token => /[\p{L}\p{N}]/u.test(token) ? (dropPlurals ? singular(token) : token) : "|");
}
/** Quantities said as words: "thirteen double sockets". */
const NUMBER_WORDS = new Set(["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty",
  "sixty", "seventy", "eighty", "ninety", "hundred", "thousand"]);
const ONE = new Set(["1", "one"]);
const NUMBER_VALUES: Readonly<Record<string, number>> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100,
  thousand: 1000 };
/** Amounts said without a plain number ("half day", "a couple of days") cannot be checked against the quantity. */
const VAGUE_AMOUNTS = new Set(["half", "halves", "quarter", "quarters", "couple", "few", "several", "fortnight", "week", "weeks"]);
/** A labour line's numbers are its quantity ("3 electrician days"): when the line carries a quantity, every number said
 * must be it, and a line without one confirms none. A number glued to letters ("3days", "x3"), a decimal ("1.5", read
 * as 1 and 5) or a vague amount ("half") cannot be checked, so the line needs a price. */
function numbersAreQuantity(lineTokens: readonly string[], quantity: string | null | undefined): boolean {
  if (quantity === undefined) return true;
  return lineTokens.every(token => VAGUE_AMOUNTS.has(token) ? false
    : isNumber(token) ? countIsQuantity(token, quantity) : !/\p{N}/u.test(token));
}
/** Whether a spoken count is the line's quantity. No quantity (null) confirms nothing; an absent field is not checked. */
function countIsQuantity(count: string, quantity: string | null | undefined): boolean {
  if (quantity === undefined) return true;
  if (quantity === null || !/^\s*\d+(?:\.\d+)?\s*$/u.test(quantity)) return false;
  const value = /^\p{N}+$/u.test(count) ? Number(count) : NUMBER_VALUES[count];
  return value !== undefined && value === Number(quantity);
}
const isNumber = (token: string): boolean => /^\p{N}+$/u.test(token) || NUMBER_WORDS.has(token);
/** The only ways a line may start before its quantity and name. A material is a cost, so only "supply" leads it. */
// Bare "supply" never leads an item: a fitted price covers fitting the builder did not say.
const ITEM_LEADS: readonly (readonly string[])[] = [[], ["fit"], ["install"], ["hang"], ["lay"], ["supply", "and", "fit"],
  ["supply", "and", "install"]];
const MATERIAL_LEADS: readonly (readonly string[])[] = [[], ["supply"]];

/** One spelling for a line: "1,200" is one number, "4 × 2" is "4 x 2", and "&" is "and". */
function plain(text: string): string {
  return text.toLowerCase().replace(/(\p{N}),(?=\p{N}{3}(?!\p{N}))/gu, "$1").replace(/(\p{N})\s*[×x]\s*(?=\p{N})/gu, "$1 x ")
    .replace(/&/gu, " and ").replace(/\s+/gu, " ").trim();
}

/**
 * An item or material rate prices a line only when the line is exactly: an allowed lead ("supply and fit"), an
 * optional count ("six", "12"), then the rate's name, word for word with plurals dropped. Anything else, such as a
 * place, a size or rating, a second thing or other work, leaves the line needing a price. A missed match only costs
 * the builder a typed price; a wrong one would price work the rate does not cover.
 */
function nameIsTheLine(rate: PriceBookRate, lineTokens: readonly string[], rawTokens: readonly string[],
  quantity: string | null | undefined): boolean {
  const name = tokens(plain(rate.name));
  if (name.length === 0 || name.includes("|")) return false;
  const leads = rate.kind === "material" ? MATERIAL_LEADS : ITEM_LEADS;
  const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((token, i) => token === b[i]);
  let end = lineTokens.length;
  while (end > 0 && lineTokens[end - 1] === "|") end -= 1; // a full stop at the end changes nothing
  const line = lineTokens.slice(0, end);
  return leads.some(lead => {
    if (!same(line.slice(0, lead.length), lead)) return false;
    const rest = line.slice(lead.length);
    if (same(rest, name)) return true;
    if (rest.length === 0 || !isNumber(rest[0]!) || !same(rest.slice(1), name)) return false;
    // A count must agree with the name: "Fit 6 panel door" is one six-panel door, never six "Panel door"s, and
    // "Supply and fit 5 lever lock" is one five-lever lock. More than one needs the plural; one needs the singular.
    const raw = rawTokens[end - 1]!, plural = raw !== singular(raw);
    return (ONE.has(rest[0]!) ? !plural : plural) && countIsQuantity(rest[0]!, quantity);
  });
}

/**
 * How well a rate fits a line, or null when it does not. Trade must match, and every word of the rate's name must
 * be in the line's words. A labour rate also needs the line measured in its own unit (day or hour); its unit words
 * ("day", "rate") are not part of the match. An item or material also needs the line to be its name and nothing else
 * (see nameIsTheLine) and the units to agree; a line without a unit fits an "each" rate.
 */
function fit(rate: PriceBookRate, line: PriceableLine, lineWords: Set<string>, lineTokens: readonly string[],
  rawTokens: readonly string[]): number | null {
  if (rate.trade !== line.trade) return null;
  const lineUnit = normalUnit(line.unit), rateUnit = normalUnit(rate.unit);
  const named = [...words(plain(rate.name))].filter(word => rate.kind !== "labour" || !LABOUR_UNIT_WORDS.has(word));
  const nameFits = named.length > 0 && named.every(word => lineWords.has(word));
  if (!nameFits) return null;
  // A labour rate cannot cover supply, even when the line just says "with materials".
  if (rate.kind === "labour") {
    const text = plain(line.description);
    // A decimal or fraction ("1.1 days", "1/2 day") splits into numbers that can each equal the quantity, so it is never checked token by token.
    const amountUnclear = line.quantity !== undefined && /\p{N}\s*[.,/]\s*\p{N}/u.test(text);
    const includesSupply = /\b(?:suppl(?:y|ied|ying|ies)|(?:with(?: all)?|including|includes|incl?\.?|inclusive of) (?:all )?materials?|materials? (?:included|inclusive|inc|incl))\b/u.test(text);
    return lineUnit === rateUnit && !includesSupply && !amountUnclear && numbersAreQuantity(lineTokens, line.quantity)
      ? named.length : null;
  }
  if (!nameIsTheLine(rate, lineTokens, rawTokens, line.quantity)) return null;
  return unitsAgree(rate, line, named) ? named.length : null;
}

/** An item or material unit agrees with the line's: "6 sockets" has unit "socket" or none, and both meet a "Double
 * socket, each" rate. Only the item's own noun counts: "days" or "m" is a different unit even when the line names it. */
function unitsAgree(rate: PriceBookRate, line: PriceableLine, named: readonly string[]): boolean {
  const lineUnit = normalUnit(line.unit), rateUnit = normalUnit(rate.unit);
  return lineUnit === rateUnit || (rateUnit === "each" && (lineUnit === "" || lineUnit === "each" || named.includes(lineUnit)));
}

/**
 * A line names several items when anything is joined after its lead: "and", "plus", "then", a comma, a semicolon or
 * "+". Only "supply and fit" (or "supply and install") at the start is one piece of work. One rate never prices several
 * items, so the builder prices a joined line.
 */
function namesSeveralItems(description: string): boolean {
  const text = plain(description).trim().replace(/^supply and (?:fit|install)\b/u, "");
  return /(?:^|[^\p{L}\p{N}])(?:and|plus|then)(?=$|[^\p{L}\p{N}])|[;,+]/u.test(text);
}

/**
 * V2-Q127: two rates with the same key are the same price twice: the same kind, trade and unit (as the matcher reads
 * them, so "days" is "day") and the same name, ignoring case, spacing, punctuation and plain plurals.
 */
export function priceBookRateKey(rate: Pick<PriceBookRate, "kind" | "trade" | "unit" | "name">): string {
  return JSON.stringify([rate.kind, rate.trade, normalUnit(rate.unit), tokens(plain(rate.name)).filter(token => token !== "|").join(" ")]);
}

/**
 * Fills each line's unit price. A said price is kept exactly. Otherwise the single best-fitting rate (the one whose
 * name has the most matching words) prices it; a tie, no rate at all, or a line that joins several items leaves the
 * line as "needs a price".
 */
export function priceFromBook(lines: readonly PriceableLine[], rates: readonly PriceBookRate[]): PricedLine[] {
  const book = rates.map(rate => priceBookRateV1.parse(rate));
  const ids = new Set(book.map(rate => rate.rateId));
  if (ids.size !== book.length) throw new RangeError("Each rate appears once, at its current revision");
  return lines.map((input): PricedLine => {
    const parsed = priceableLineV1.safeParse(input);
    if (!parsed.success) throw new RangeError("A line is plain text with a whole, non-negative pence price or none");
    const line = parsed.data;
    if (line.unitPricePence !== null) return { source: "said", unitPricePence: line.unitPricePence };
    if (namesSeveralItems(line.description)) return { source: "needs_price", unitPricePence: null, reason: "several_items" };
    const text = plain(line.description), lineWords = words(text), lineTokens = tokens(text), rawTokens = tokens(text, false);
    const scored = book.flatMap(rate => {
      const score = fit(rate, line, lineWords, lineTokens, rawTokens);
      return score === null ? [] : [{ rate, score }];
    });
    if (scored.length === 0) return { source: "needs_price", unitPricePence: null, reason: "no_rate" };
    const best = Math.max(...scored.map(item => item.score));
    // A closer rate that names more of the line but does not fit it exactly means the line is not what the looser rate
    // covers ("Fencing including panels in the garden" against a "Fencing including panels" rate and a "Fencing day"
    // rate): it needs a price, never the looser rate, whatever the closer rate's unit (PB-07 review: "Fencing including
    // panels" in days must not take the "Fencing day" labour rate because the panels rate is per metre).
    // Equally, a labour rate never takes a line that an item or material rate in the same unit names just as closely
    // but does not fit ("Fencing with materials" in days, against a fitted "Fencing" day rate and a "Fencing day" rate):
    // the line may include materials the labour rate does not cover.
    const top = scored.filter(item => item.score === best);
    const labourTop = top.every(item => item.rate.kind === "labour");
    const closer = book.some(rate => rate.trade === line.trade && !scored.some(item => item.rate === rate) && (() => {
      const named = [...words(plain(rate.name))].filter(word => rate.kind !== "labour" || !LABOUR_UNIT_WORDS.has(word));
      if (named.length === 0 || !named.every(word => lineWords.has(word))) return false;
      return named.length > best || (named.length === best && labourTop && rate.kind !== "labour" && unitsAgree(rate, line, named));
    })());
    if (closer) return { source: "needs_price", unitPricePence: null, reason: "no_rate" };
    if (top.length > 1) return { source: "needs_price", unitPricePence: null, reason: "two_rates_fit" };
    const { rate } = top[0]!;
    return { source: "price_book", unitPricePence: sellPencePerUnit(rate), rate: { rateId: rate.rateId, revision: rate.revision, name: rate.name } };
  });
}
