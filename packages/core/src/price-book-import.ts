import { PRICE_BOOK_KINDS, PRICE_BOOK_MAX_MARKUP_BASIS_POINTS, PRICE_BOOK_MAX_PENCE, PRICE_BOOK_TRADES, priceBookRateKey, priceBookRateV1,
  priceFromBook, type PriceBookKind, type PriceBookTrade } from "./price-book.js";

/**
 * V2-Q127: a builder's existing price list, pasted from a spreadsheet or a CSV file, read into price-book rates.
 * Nothing here writes. Every row is either ready (each value read plainly from the list, or from a choice the builder
 * made for the whole list) or left open with the reason, for the builder to add by hand. A value is never guessed:
 * a price that is not a plain net amount, a unit or trade the price book does not know, or a row the list states twice,
 * stays open.
 */
export const PRICE_LIST_IMPORT_VERSION = "price-list-import.v1" as const;
export const PRICE_LIST_IMPORT_MAX_ROWS = 500;
export const PRICE_LIST_IMPORT_MAX_CHARS = 200_000;

/** One rate as the price book stores it, without ids: what the import adds. */
export type ImportedRate = { kind: PriceBookKind; name: string; trade: PriceBookTrade; unit: string; pencePerUnit: number; markupBasisPoints: number };
/** The builder's choice for rows whose list does not say, made once for the whole list. Null means "not chosen". */
export type PriceListDefaults = { kind: PriceBookKind | null; trade: PriceBookTrade | null };

export type PriceListRow =
  | { line: number; status: "ready"; rate: ImportedRate }
  | { line: number; status: "open"; cells: string[]; reasons: string[] };

export type PriceListField = "name" | "price" | "unit" | "kind" | "trade" | "markup";
export type PriceListProblem = "empty" | "too_long" | "too_many_rows" | "no_name_column" | "no_price_column" | "two_columns_for_one_field"
  | "price_includes_vat" | "vat_column" | "unclosed_quote" | "heading_note";
export type PriceListPreview =
  | { ok: true; columns: Partial<Record<PriceListField, string>>; ignored: string[]; rows: PriceListRow[] }
  | { ok: false; problem: PriceListProblem };

/** Header words for each field, after lower-casing and dropping punctuation and "(£)"-style notes. */
const HEADERS: Readonly<Record<PriceListField, readonly string[]>> = {
  name: ["name", "item", "description", "product", "material", "work", "item name", "product name"],
  price: ["price", "rate", "cost", "unit price", "unit cost", "unit rate", "net price", "net", "price ex vat", "price exc vat",
    "cost ex vat", "rate ex vat", "your cost", "cost price"],
  unit: ["unit", "units", "per", "uom", "priced by", "unit of measure"],
  kind: ["kind", "type", "price type", "kind of price"],
  trade: ["trade"],
  markup: ["markup", "mark up", "markup percent", "markup %", "markup percentage"],
};
/** Whether a heading says its money includes VAT. Word lists, not a backtracking pattern, so a 200k-character heading is read once. */
function grossHeading(words: readonly string[]): boolean {
  if (words.includes("gross")) return true;
  const vat = words.indexOf("vat"), lastVat = words.lastIndexOf("vat");
  if (vat < 0) return false;
  const firstInc = words.findIndex(w => ["inc", "incl", "including", "inclusive", "with"].includes(w));
  const lastInc = words.findLastIndex(w => ["inc", "incl", "included", "including"].includes(w));
  return (firstInc >= 0 && firstInc < lastVat) || lastInc > vat;
}
/**
 * Bracketed notes a price or markup heading may carry. Any other note ("Price (p)", "Price (per 100)", "Price (EUR)",
 * "Markup (£)") changes what the numbers mean, so the list is refused rather than read as plain pounds or percent.
 */
const PRICE_NOTES = new Set(["", "£", "gbp", "net", "each", "ex vat", "exc vat", "excl vat", "excluding vat", "before vat", "£ ex vat", "£ exc vat"]);
const MARKUP_NOTES = new Set(["", "%", "percent"]);
const headingNotes = (cell: string) => [...cell.matchAll(/\(([^)]*)\)/gu)].map(m => m[1]!.toLowerCase().replace(/[^\p{L}\p{N}%£]+/gu, " ").trim());

/** The kinds a list may name, in its own words. Anything else leaves the row open. */
const KIND_WORDS: Readonly<Record<string, PriceBookKind>> = {
  labour: "labour", labor: "labour", "day rate": "labour", "hourly rate": "labour",
  item: "item", "fitted item": "item", fitted: "item", "supply and fit": "item",
  material: "material", materials: "material",
};
/** Units a labour rate may have, as the price book reads them; "per day" and "/hr" are the same thing. */
const LABOUR_UNITS: Readonly<Record<string, "day" | "hour">> = { day: "day", days: "day", hour: "hour", hours: "hour", hr: "hour", hrs: "hour" };

function headerKey(cell: string): string {
  return cell.toLowerCase().replace(/\([^)]*\)/gu, " ").replace(/[£$€]/gu, " ").replace(/[^\p{L}\p{N}%]+/gu, " ").trim().replace(/\s+/gu, " ");
}

/** The headings line decides the separator: a tab, else a comma, else a semicolon. */
export function priceListSeparator(text: string): "\t" | "," | ";" {
  const firstLine = text.split(/\r?\n|\r/u).find(line => line.trim() !== "") ?? "";
  return firstLine.includes("\t") ? "\t" : firstLine.includes(",") ? "," : firstLine.includes(";") ? ";" : "\t";
}

/**
 * Splits CSV or tab-separated text into rows of cells. A cell in double quotes may hold the separator, line breaks
 * and doubled quotes. Returns null when a quote is never closed, because the rest of the list could not be read
 * safely. Each row keeps the line it starts on, for the builder.
 */
export function splitPriceList(text: string): { line: number; cells: string[] }[] | null {
  const separator = priceListSeparator(text);
  const rows: { line: number; cells: string[] }[] = [];
  let cells: string[] = [], cell = "", quoted = false, atStart = true, line = 1, rowLine = 1;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]!;
    if (quoted) {
      if (char === "\"") {
        if (text[i + 1] === "\"") { cell += "\""; i += 1; } else quoted = false;
      } else {
        if (char === "\n") line += 1;
        cell += char;
      }
      continue;
    }
    if (char === "\"" && atStart) { quoted = true; atStart = false; continue; }
    if (char === separator) { cells.push(cell); cell = ""; atStart = true; continue; }
    if (char === "\r" && text[i + 1] === "\n") continue;
    if (char === "\n" || char === "\r") {
      cells.push(cell); rows.push({ line: rowLine, cells }); cells = []; cell = ""; atStart = true; line += 1; rowLine = line;
      continue;
    }
    if (atStart && (char === " " || char === "\t")) { cell += char; continue; }
    atStart = false;
    cell += char;
  }
  if (quoted) return null;
  cells.push(cell);
  rows.push({ line: rowLine, cells });
  return rows.filter(row => row.cells.some(value => value.trim() !== ""));
}

const MONEY = /^£?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/u;
const NET_SUFFIX = /\s*(?:\+\s*vat|(?:ex|exc|excl|excluding|plus)\.?\s*vat)$/iu;
/** "£1,200.50", "65", "12.5 + VAT" to whole pence; null when the cell is not one plain net amount. Never rounds. */
export function pricePence(cell: string): number | null {
  const match = MONEY.exec(cell.trim().replace(NET_SUFFIX, "").trim());
  if (!match) return null;
  const pence = Number(match[1]!.replace(/,/gu, "")) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(pence) ? pence : null;
}
const PERCENT = /^(\d{1,3})(?:\.(\d{1,2}))?\s*%?$/u;
function basisPoints(cell: string): number | null {
  const match = PERCENT.exec(cell.trim());
  return match ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0")) : null;
}
const clean = (cell: string) => cell.trim().replace(/\s+/gu, " ");
/** A spreadsheet formula, kept out so it can never run when the list is exported again. */
const FORMULA = /^[=+\-@]/u;

/** Whether a quote line that is just this name would get this rate: if not, the rate could never be used. */
function nameCanPrice(rate: ImportedRate): boolean {
  if (rate.kind === "labour") return true;
  const probe = { rateId: "00000000-0000-4000-8000-000000000000", revision: 1, ...rate };
  try {
    return priceFromBook([{ description: rate.name, unit: rate.unit, trade: rate.trade, unitPricePence: null }], [probe])[0]?.source === "price_book";
  } catch { return false; }
}

function readRow(cells: readonly string[], at: Partial<Record<PriceListField, number>>, width: number, defaults: PriceListDefaults,
  separator: string): { rate: ImportedRate } | { reasons: string[] } {
  const reasons: string[] = [];
  const value = (field: PriceListField) => at[field] === undefined ? "" : clean(cells[at[field]!] ?? "");
  // A row whose cells do not line up with the headings may have a value split across two cells (an unquoted
  // "£1,200.50" in a comma list), so none of its values can be trusted, even when the extra cells are blank.
  // An unquoted "£1,200.50" in a comma list leaves "200.50" in the next cell; if that cell was meant to be blank or
  // left off, the count still lines up. A next cell that is exactly a thousands group is never trusted.
  const afterPrice = at.price === undefined ? undefined : cells[at.price + 1];
  if (separator === "," && afterPrice !== undefined && /^\d{3}(?:\.\d{1,2})?$/u.test(afterPrice.trim())) {
    reasons.push("The price may have been split at a comma (such as 1,200.50). Put quote marks around a price with a comma, or leave the comma out.");
  }
  // The mirror case: "1,200" split so that "200" lands in the price and "1" in the cell before it.
  const beforePrice = at.price === undefined || at.price === 0 ? undefined : cells[at.price - 1];
  if (separator === "," && beforePrice !== undefined && /^£?\s*\d{1,3}$/u.test(beforePrice.trim())
    && /^\d{3}(?:\.\d{1,2})?$/u.test((cells[at.price!] ?? "").trim())) {
    reasons.push("The price may have been split at a comma (such as 1,200.50). Put quote marks around a price with a comma, or leave the comma out.");
  }
  if (cells.length !== width) reasons.push("This row has a different number of cells from the headings. A price with a comma, such as 1,200.50, needs quote marks around it.");

  const name = value("name");
  if (!name) reasons.push("No name.");
  else if (name.length > 100) reasons.push("The name is longer than 100 characters.");
  else if (FORMULA.test(name)) reasons.push("The name starts like a spreadsheet formula.");

  const kindCell = value("kind").toLowerCase();
  const kind = kindCell ? KIND_WORDS[kindCell] ?? null : defaults.kind;
  if (kindCell && !kind) reasons.push(`“${value("kind")}” is not labour, a fitted item or a material.`);
  else if (!kind) reasons.push("The list does not say if this is labour, a fitted item or a material. Choose one for the whole list, or add it by hand.");

  const tradeCell = value("trade");
  const trade = tradeCell ? PRICE_BOOK_TRADES.find(known => known.toLowerCase() === tradeCell.toLowerCase()) ?? null : defaults.trade;
  if (tradeCell && !trade) reasons.push(`“${tradeCell}” is not one of Complete Works' trades.`);
  else if (!trade) reasons.push("The list does not give a trade. Choose one for the whole list, or add it by hand.");

  let unit = value("unit").toLowerCase().replace(/^(?:per\s+|\/\s*)/u, "").trim();
  if (!unit) reasons.push("No unit, such as each, m2 or day.");
  else if (/^[\p{N}\s.,£$€%]+$/u.test(unit)) reasons.push(`“${value("unit")}” is a number, not a unit such as each, m2 or day.`);
  else if (unit.length > 40) reasons.push("The unit is longer than 40 characters.");
  else if (kind === "labour") {
    const labourUnit = LABOUR_UNITS[unit];
    if (labourUnit) unit = labourUnit;
    else reasons.push("Labour is priced by the day or the hour.");
  }

  const priceCell = value("price");
  const pence = priceCell ? pricePence(priceCell) : null;
  if (!priceCell) reasons.push("No price.");
  // In a semicolon list (a European export) a comma may be the decimal point, so "1,250" is never read either way.
  else if (separator === ";" && priceCell.includes(",")) reasons.push(`“${priceCell}” has a comma in it, which could be a decimal point in this list. Type it without the comma, such as 1250.`);
  else if (pence === null) reasons.push(`“${priceCell}” is not one plain price before VAT, such as 65 or £1,200.50.`);
  else if (pence < 1) reasons.push("A price must be more than £0.00.");
  else if (pence > PRICE_BOOK_MAX_PENCE) reasons.push("A price can be at most £100,000 a unit.");

  const markupCell = value("markup");
  let markup = 0;
  if (markupCell) {
    const read = basisPoints(markupCell);
    if (read === null || read > PRICE_BOOK_MAX_MARKUP_BASIS_POINTS) reasons.push(`“${markupCell}” is not a markup from 0 to 500%.`);
    // "0.2" may be a fraction (20%) or 0.2%: a spreadsheet's percent cell often pastes as a fraction. Ask, never guess.
    else if (read > 0 && read < 100 && !markupCell.includes("%")) reasons.push(`“${markupCell}” could mean ${markupCell}% or ${Math.round(Number(markupCell) * 100)}%. Write it with a % sign.`);
    else if (read > 0 && kind !== null && kind !== "material") reasons.push("Only a material has a markup.");
    else markup = read;
  }

  if (reasons.length || !kind || !trade || pence === null) return { reasons };
  const rate: ImportedRate = { kind, name, trade, unit, pencePerUnit: pence, markupBasisPoints: kind === "material" ? markup : 0 };
  if (!priceBookRateV1.safeParse({ rateId: "00000000-0000-4000-8000-000000000000", revision: 1, ...rate }).success) {
    return { reasons: ["Complete Works could not read this row as a price."] };
  }
  if (!nameCanPrice(rate)) {
    return { reasons: ["No quote line could get a price with this name. Use one item's plain name: no punctuation, and no “and” between two things."] };
  }
  return { rate };
}

/**
 * Reads a pasted price list. The first row with any text is the headings; a name and a price column are needed.
 * `existing` is the firm's current book: a row that is already in it is left open, so the import only ever adds new
 * prices and a changed price is made on the rate itself.
 */
export function previewPriceList(text: string, defaults: PriceListDefaults,
  existing: readonly { kind: PriceBookKind; trade: PriceBookTrade; unit: string; name: string }[] = []): PriceListPreview {
  if (text.length > PRICE_LIST_IMPORT_MAX_CHARS) return { ok: false, problem: "too_long" };
  if (defaults.kind !== null && !PRICE_BOOK_KINDS.includes(defaults.kind)) throw new RangeError("Unknown kind");
  if (defaults.trade !== null && !PRICE_BOOK_TRADES.includes(defaults.trade)) throw new RangeError("Unknown trade");
  const table = splitPriceList(text);
  if (table === null) return { ok: false, problem: "unclosed_quote" };
  const [header, ...body] = table;
  if (!header) return { ok: false, problem: "empty" };
  if (body.length > PRICE_LIST_IMPORT_MAX_ROWS) return { ok: false, problem: "too_many_rows" };

  const at: Partial<Record<PriceListField, number>> = {}, columns: Partial<Record<PriceListField, string>> = {}, ignored: string[] = [];
  for (const [index, raw] of header.cells.entries()) {
    // A money column that includes VAT is refused outright: the book is net, and guessing the VAT rate is not allowed.
    const words = raw.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ");
    if (grossHeading(words) && words.some(w => ["price", "cost", "rate", "total", "amount"].includes(w))) return { ok: false, problem: "price_includes_vat" };
    const key = headerKey(raw);
    const field = (Object.keys(HEADERS) as PriceListField[]).find(name => HEADERS[name].includes(key));
    // A note that changes the unit of the money (pence, per 100, euros, a markup in pounds) is never read as plain pounds or percent.
    if (field === "price" && (headingNotes(raw).some(note => !PRICE_NOTES.has(note)) || /[$€]/u.test(raw))) return { ok: false, problem: "heading_note" };
    if (field === "markup" && (headingNotes(raw).some(note => !MARKUP_NOTES.has(note)) || /[£$€]/u.test(raw))) return { ok: false, problem: "heading_note" };
    if (!field) {
      // A separate VAT column may say the prices include it; the book is net, so the list is refused rather than guessed.
      if (/^(?:vat|vat rate|vat %|vat included|tax)$/u.test(key)) return { ok: false, problem: "vat_column" };
      if (raw.trim()) ignored.push(clean(raw));
      continue;
    }
    if (at[field] !== undefined) return { ok: false, problem: "two_columns_for_one_field" };
    at[field] = index;
    columns[field] = clean(raw);
  }
  if (at.name === undefined) return { ok: false, problem: "no_name_column" };
  if (at.price === undefined) return { ok: false, problem: "no_price_column" };

  const separator = priceListSeparator(text);
  const read = body.map(row => ({ row, result: readRow(row.cells, at, header.cells.length, defaults, separator) }));
  const inBook = new Set(existing.map(rate => priceBookRateKey(rate)));
  const counts = new Map<string, number>();
  for (const { result } of read) if ("rate" in result) {
    const key = priceBookRateKey(result.rate);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const rows = read.map(({ row, result }): PriceListRow => {
    if ("reasons" in result) return { line: row.line, status: "open", cells: row.cells.map(clean), reasons: result.reasons };
    const key = priceBookRateKey(result.rate);
    if (inBook.has(key)) {
      return { line: row.line, status: "open", cells: row.cells.map(clean),
        reasons: ["This price is already in your prices. Change it there instead, so quotes use one price."] };
    }
    if ((counts.get(key) ?? 0) > 1) {
      return { line: row.line, status: "open", cells: row.cells.map(clean),
        reasons: ["The list gives this price more than once. Add the right one by hand."] };
    }
    return { line: row.line, status: "ready", rate: result.rate };
  });
  return { ok: true, columns, ignored, rows };
}
