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
/** Quantities said as words: "six double sockets", "a pair of doors". */
const NUMBER_WORDS = new Set(["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "fifteen", "twenty", "dozen", "pair", "couple"]);
/** Fitting the item: the work an item's fitted price, or a material's sell price, covers. */
const FITTING = new Set(["fit", "fitted", "fitting", "supply", "supplied", "supplying", "install", "installed", "installing",
  "hang", "hung", "hanging", "lay", "laid", "laying", "mount", "mounted", "mounting", "provide", "provided"]);
/** Preparing for the fit, said before the item and only alongside a fitting word: "chase, wire and fit double sockets". */
const PREP = new Set(["cut", "cutting", "chase", "chased", "chasing", "wire", "wired", "wiring", "drill", "drilled", "drilling",
  "prepare", "prepared", "prep", "mark"]);
/** Finishing the fit, only alongside a fitting word: "fit double sockets, then test"; "test and commission" alone is not fitting. */
const FINISH = new Set(["test", "tested", "testing", "commission", "commissioned", "commissioning", "connect", "connected",
  "connecting", "check", "checked"]);
/** Words that start a place or purpose after the item: "doors, for the loft", "sockets in the service cupboard". */
const QUALIFIER_STARTS = new Set(["in", "on", "to", "for", "at", "from", "into", "near", "behind", "under", "above", "below",
  "inside", "outside", "throughout", "upstairs", "downstairs", "across", "between", "along", "around", "over"]);
const JOIN_WORDS = new Set(["and", "plus", "then"]);
const isNumber = (token: string): boolean => /^\p{N}+$/u.test(token) || NUMBER_WORDS.has(token);

/** "1,200" is one number, not a list. */
function groupedNumbers(text: string): string {
  return text.replace(/(\p{N}),(?=\p{N}{3}(?!\p{N}))/gu, "$1");
}

/**
 * The rate's name must be one phrase in the line (only stop words may sit inside it, as in "box of screws"), and every
 * other word in the line must be one the fitted price covers. Before the item: quantities, stop words and fitting
 * words, with preparing or finishing words only alongside a fitting word. After it: quantities, a place or purpose
 * ("in the double bedroom", "for the loft"), or finishing work ("then test"). Any other word, such as "handle" in "door
 * handle", "wire" in "supply double sockets and wire", or "strip out" in "strip out LED strip", leaves the line open.
 * A missed match only costs the builder a typed price; a wrong match would price work the rate does not cover.
 */
function itemPhraseFits(nameTokens: readonly string[], lineTokens: readonly string[]): boolean {
  if (nameTokens.length === 0) return false;
  return lineTokens.some((token, index) => {
    if (token !== nameTokens.at(-1)) return false;
    let at = index - 1;
    for (let wanted = nameTokens.length - 2; wanted >= 0; wanted -= 1) {
      while (at >= 0 && STOP_WORDS.has(lineTokens[at]!) && lineTokens[at] !== nameTokens[wanted]) at -= 1;
      if (lineTokens[at] !== nameTokens[wanted]) return false;
      at -= 1;
    }
    return coveredByFit(lineTokens.slice(0, at + 1), lineTokens.slice(index + 1));
  });
}

function coveredByFit(before: readonly string[], after: readonly string[]): boolean {
  let fitting = false, needsFitting = false;
  for (const token of before) {
    if (FITTING.has(token)) fitting = true;
    else if (PREP.has(token) || FINISH.has(token)) needsFitting = true;
    else if (!(token === "|" || JOIN_WORDS.has(token) || STOP_WORDS.has(token) || isNumber(token))) return false;
  }
  let qualifying = false;
  for (const token of after) {
    if (token === "|" || JOIN_WORDS.has(token)) { qualifying = false; continue; }
    if (qualifying) continue;
    if (QUALIFIER_STARTS.has(token)) qualifying = true;
    else if (FINISH.has(token)) needsFitting = true;
    else if (!(STOP_WORDS.has(token) || isNumber(token))) return false;
  }
  return fitting || !needsFitting;
}

/**
 * How well a rate fits a line, or null when it does not. Trade must match, and every word of the rate's name must
 * be in the line's words. A labour rate also needs the line measured in its own unit (day or hour); its unit words
 * ("day", "rate") are not part of the match. An item or material also needs its name to be one phrase that ends the
 * item in the line (see itemPhraseFits) and the units to agree; a line without a unit fits an "each" rate.
 */
function fit(rate: PriceBookRate, line: PriceableLine, lineWords: Set<string>, lineTokens: readonly string[]): number | null {
  if (rate.trade !== line.trade) return null;
  const lineUnit = normalUnit(line.unit), rateUnit = normalUnit(rate.unit);
  const named = [...words(rate.name)].filter(word => rate.kind !== "labour" || !LABOUR_UNIT_WORDS.has(word));
  const nameFits = named.length > 0 && named.every(word => lineWords.has(word));
  if (!nameFits) return null;
  if (rate.kind === "labour") return lineUnit === rateUnit ? named.length : null;
  if (!itemPhraseFits(tokens(rate.name).filter(token => token !== "|" && !STOP_WORDS.has(token)), lineTokens)) return null;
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
  if (WORK_VERBS.has(word)) return true;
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
  // "Hang doors, for the loft": a part that starts with a place or purpose qualifies the item before it.
  const items = parts.filter(part => !QUALIFIER_STARTS.has(part.trim().split(/[^\p{L}\p{N}]+/u)[0] ?? "")
    && [...words(part)].some(word => !isWorkVerb(word) && !isNumber(word)));
  return items.length > 1;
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
