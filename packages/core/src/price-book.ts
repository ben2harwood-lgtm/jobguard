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
  unitPricePence: z.number().int().min(0).nullable() });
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
  if (/(?:ss|us|is)$/u.test(word) || word.length < 4) return word;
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
function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) ?? []).map(token => /[\p{L}\p{N}]/u.test(token) ? singular(token) : "|");
}
/** Quantities said as words: "thirteen double sockets", "a pair of doors". */
const NUMBER_WORDS = new Set(["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty", "thirty", "forty", "fifty",
  "sixty", "seventy", "eighty", "ninety", "hundred", "thousand", "dozen", "pair", "couple"]);
/** Supplying the item: covered by an item's fitted price and a material's sell price. */
const SUPPLY = new Set(["supply", "supplied", "supplying", "new"]);
/** Fitting the item: covered by an item's fitted price, never by a material's cost. */
const FITTING = new Set(["fit", "fitted", "fitting", "install", "installed", "installing", "hang", "hung", "hanging", "lay",
  "laid", "laying", "mount", "mounted", "mounting"]);
/** Preparing for the fit, said before the fitting word: "chase, wire and fit double sockets". */
const PREP = new Set(["cut", "cutting", "chase", "chased", "chasing", "wire", "wired", "wiring", "drill", "drilled", "drilling",
  "prepare", "prepared", "prep", "mark"]);
/** Finishing the fit, only alongside a fitting word: "fit double sockets, then test"; "test and commission" alone is not fitting. */
const FINISH = new Set(["test", "tested", "testing", "commission", "commissioned", "commissioning", "connect", "connected",
  "connecting", "check", "checked"]);
/** Words that never change what is priced: "box of the screws", "6 x doors". */
const FILLER = new Set(["a", "an", "the", "of", "x"]);
const isNumber = (token: string): boolean => /^\p{N}+$/u.test(token) || NUMBER_WORDS.has(token);

/** "1,200" is one number, not a list. */
function groupedNumbers(text: string): string {
  return text.replace(/(\p{N}),(?=\p{N}{3}(?!\p{N}))/gu, "$1");
}

/**
 * An item or material rate prices a line only when the line is the rate's name and nothing else, apart from:
 * - before it, a quantity ("six", "12", "two boxes of"), supplying words, and for an item the fitting words, with
 *   preparing words only ahead of a fitting word ("chase, wire and fit");
 * - after it, finishing work alongside a fitting word ("then test").
 * Any other word, such as a place, a second thing or other work ("in the hall", "and wire", "strip out"), leaves the
 * line needing a price. A missed match only costs the builder a typed price; a wrong one would price work the rate
 * does not cover. A material is a cost, so a line that also fits it needs a fitted-item rate.
 */
function nameIsTheLine(rate: PriceBookRate, lineTokens: readonly string[]): boolean {
  const name = tokens(rate.name).filter(token => token !== "|" && !FILLER.has(token));
  if (name.length === 0) return false;
  const core = lineTokens.filter(token => !FILLER.has(token));
  let at = 0, fitting = false, needsFitting = false, prepAfterFit = false;
  for (; at < core.length; at += 1) {
    const token = core[at]!;
    if (FITTING.has(token)) { if (rate.kind === "material") return false; fitting = true; }
    else if (PREP.has(token)) { needsFitting = true; prepAfterFit ||= fitting; }
    else if (FINISH.has(token)) needsFitting = true;
    else if (!(token === "|" || token === "and" || token === "then" || SUPPLY.has(token) || isNumber(token))) break;
  }
  if (prepAfterFit) return false;
  const unitWord = normalUnit(rate.unit);
  const starts = core[at] === unitWord && core[at + 1] !== undefined ? [at, at + 1] : [at];
  return starts.some(start => {
    if (!name.every((word, offset) => core[start + offset] === word)) return false;
    let finished = false;
    for (const token of core.slice(start + name.length)) {
      if (FINISH.has(token)) finished = true;
      else if (!(token === "|" || token === "and" || token === "then")) return false;
    }
    return !((needsFitting || finished) && (!fitting || rate.kind === "material"));
  });
}

/**
 * How well a rate fits a line, or null when it does not. Trade must match, and every word of the rate's name must
 * be in the line's words. A labour rate also needs the line measured in its own unit (day or hour); its unit words
 * ("day", "rate") are not part of the match. An item or material also needs the line to be its name and nothing else
 * (see nameIsTheLine) and the units to agree; a line without a unit fits an "each" rate.
 */
function fit(rate: PriceBookRate, line: PriceableLine, lineWords: Set<string>, lineTokens: readonly string[]): number | null {
  if (rate.trade !== line.trade) return null;
  const lineUnit = normalUnit(line.unit), rateUnit = normalUnit(rate.unit);
  const named = [...words(rate.name)].filter(word => rate.kind !== "labour" || !LABOUR_UNIT_WORDS.has(word));
  const nameFits = named.length > 0 && named.every(word => lineWords.has(word));
  if (!nameFits) return null;
  if (rate.kind === "labour") return lineUnit === rateUnit ? named.length : null;
  if (!nameIsTheLine(rate, lineTokens)) return null;
  // "6 sockets" has unit "socket" or none; both meet a "Double socket, each" rate. Only the item's own noun counts:
  // "days" or "m" is a different unit even when the line also names the item.
  const unitFits = lineUnit === rateUnit || (rateUnit === "each" && (lineUnit === "" || lineUnit === "each" || named.includes(lineUnit)));
  return unitFits ? named.length : null;
}

/** Where a line can join one item to another: "and", "plus", "then", "&", "+", a comma or a semicolon. */
const ITEM_JOINS = /(?:^|[^\p{L}\p{N}])(?:and|plus|then)(?=$|[^\p{L}\p{N}])|[&+;,]/u;
/** Words that say what is done, not what is priced: "supply and fit", "remove and refit", "fit, then test". */
const WORK_VERBS = new Set(["install", "hang", "rehang", "refit", "reinstall", "remove", "removal", "strip", "test", "commission",
  "connect", "reconnect", "disconnect", "prepare", "prep", "make", "good", "finish", "clean", "dispose", "take", "out", "up", "down",
  "away", "off", "lay", "fix", "secure", "replace", "renew", "repair", "move", "relocate", "set", "mark", "check", "cut", "chase", "drill", "wire", "seal", "it", "them"]);
/** A work verb in any common form: "cutting", "tested", "installed". */
function isWorkVerb(word: string): boolean {
  if (WORK_VERBS.has(word) || SUPPLY.has(word) || FITTING.has(word)) return true;
  for (const suffix of ["ing", "ed"]) {
    if (!word.endsWith(suffix)) continue;
    const stem = word.slice(0, -suffix.length);
    if ([stem, `${stem}e`, stem.slice(0, -1)].some(base => WORK_VERBS.has(base))) return true;
  }
  return false;
}

/**
 * A line names several items when two or more of its joined parts hold a word that is not a work word: "double sockets
 * and single sockets", "doors, then skirting" and "grout and silicone" do; "supply and fit double sockets" and "fit
 * double sockets, then test" do not. One rate never prices several items.
 */
function namesSeveralItems(description: string): boolean {
  const parts = groupedNumbers(description.toLowerCase()).split(new RegExp(ITEM_JOINS.source, "gu"));
  return parts.filter(part => [...words(part)].some(word => !isWorkVerb(word) && !isNumber(word))).length > 1;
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
    const lineWords = words(line.description), lineTokens = tokens(groupedNumbers(line.description));
    const scored = book.flatMap(rate => { const score = fit(rate, line, lineWords, lineTokens); return score === null ? [] : [{ rate, score }]; });
    if (scored.length === 0) return { source: "needs_price", unitPricePence: null, reason: "no_rate" };
    const best = Math.max(...scored.map(item => item.score));
    const top = scored.filter(item => item.score === best);
    if (top.length > 1) return { source: "needs_price", unitPricePence: null, reason: "two_rates_fit" };
    const { rate } = top[0]!;
    return { source: "price_book", unitPricePence: sellPencePerUnit(rate), rate: { rateId: rate.rateId, revision: rate.revision, name: rate.name } };
  });
}
