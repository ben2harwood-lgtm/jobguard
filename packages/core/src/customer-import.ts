import { z } from "zod";
import { customerTypes, customerV1, partyMatchName, siteV1, ukPostcodeV1, type CustomerV1, type SiteV1 } from "./job-parties.js";
import { splitPriceList } from "./price-book-import.js";

/**
 * Q151 / V2-DF-6a: a builder's existing customers, pasted from a spreadsheet or a CSV file, read into customers and
 * their places. Nothing here writes. Every row is either ready (each value read plainly from the list, or from a
 * choice the builder made for the whole list) or left open with a plain reason, to add by hand. A value is never
 * guessed. A row that may be a customer the firm already has is ready only once the builder says it is a new one:
 * nothing is ever merged. Cells are kept as text and never evaluated; an export escapes them (core csvCell).
 */
export const CUSTOMER_IMPORT_VERSION = "customer-import.v1" as const;
export const CUSTOMER_IMPORT_MAX_ROWS = 500;
export const CUSTOMER_IMPORT_MAX_CHARS = 200_000;

export type CustomerType = (typeof customerTypes)[number];
export type CustomerListField = "name" | "type" | "email" | "phone" | "address" | "address2" | "address3" | "town" | "postcode";
export type CustomerListProblem = "empty" | "too_long" | "too_many_rows" | "no_name_column" | "two_columns_for_one_field" | "unclosed_quote";
/** The builder's choice for rows whose list does not say, made once for the whole list. Null means "not chosen". */
export type CustomerListDefaults = { type: CustomerType | null };
/** A customer the firm already has, with the places saved with them, for "same customer?". */
export type KnownCustomer = { id: string; name: string; places: readonly { postcode: string; addressLine: string }[] };
export type ImportedCustomer = { customer: CustomerV1; site: SiteV1 | null };
export type CustomerListRow =
  | { line: number; status: "ready"; customer: CustomerV1; site: SiteV1 | null; rowKey: string;
    /** Customers the firm already has that may be this one. Non-empty: the builder must say it is a new customer first. */
    sameAs: { customerId: string; name: string; postcode: string | null }[] }
  | { line: number; status: "open"; cells: string[]; reasons: string[] };
export type CustomerListPreview =
  | { ok: true; columns: Partial<Record<CustomerListField, string>>; ignored: string[]; rows: CustomerListRow[] }
  | { ok: false; problem: CustomerListProblem };

const HEADERS: Readonly<Record<CustomerListField, readonly string[]>> = {
  name: ["name", "customer", "customer name", "client", "client name", "full name", "contact name"],
  type: ["type", "customer type", "client type"],
  email: ["email", "e mail", "email address", "e mail address"],
  phone: ["phone", "telephone", "tel", "mobile", "phone number", "telephone number", "mobile number", "contact number"],
  address: ["address", "address 1", "address line 1", "address1", "site address", "job address", "property address", "street"],
  address2: ["address 2", "address line 2", "address2"],
  address3: ["address 3", "address line 3", "address3"],
  town: ["town", "city", "town city", "town or city"],
  postcode: ["postcode", "post code", "postal code"],
};
const TYPE_WORDS: Readonly<Record<string, CustomerType>> = {
  person: "person", individual: "person", private: "person", homeowner: "person", "private customer": "person",
  business: "business", company: "business", commercial: "business",
  landlord: "landlord_or_agent", agent: "landlord_or_agent", "letting agent": "landlord_or_agent", "landlord or agent": "landlord_or_agent",
  insurer: "insurer", insurance: "insurer",
  "main contractor": "main_contractor", contractor: "main_contractor",
  "housing association": "housing_association",
  "local authority": "local_authority", council: "local_authority",
};
const headerKey = (cell: string) => cell.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const clean = (cell: string) => cell.trim().replace(/\s+/gu, " ");
const fold = (value: string) => value.normalize("NFKC").toUpperCase().trim().replace(/\s+/gu, " ");
const PHONE = /^\+?[0-9][0-9 ()-]*[0-9]$/u;
const UNIT_LINE = /^(?:flat|apartment|apt|unit|suite|studio|room|maisonette)\.?\s*(?:no\.?\s*)?[\p{L}\p{N}][\p{L}\p{N}/-]{0,9}$/iu;
const UNIT_WORD = /\b(?:flat|apartment|apt|unit|suite|maisonette)\b\.?\s*(?:no\.?\s*)?\p{N}/iu;

/** The plain key the same row always has (name, place, email, phone as read): the same row imported again adds nothing. */
export function customerImportRowKey(row: ImportedCustomer): string {
  return JSON.stringify([partyMatchName(row.customer.name), row.customer.type, row.customer.email?.toLowerCase() ?? "",
    (row.customer.phone ?? "").replace(/[^0-9+]/gu, ""), row.site ? row.site.postcode.replace(/\s/gu, "") : "",
    row.site ? row.site.addressLines.map(fold) : [], row.site ? fold(row.site.town) : "", row.site ? fold(row.site.unit ?? "") : ""]);
}
/** Two rows of one list that may be the same customer: the same name, and the same postcode or no place on either. */
const postcodeOf = (row: ImportedCustomer) => row.site ? row.site.postcode.replace(/\s/gu, "").toUpperCase() : null;
const maySame = (a: ImportedCustomer, b: ImportedCustomer) => partyMatchName(a.customer.name) === partyMatchName(b.customer.name)
  && (postcodeOf(a) === null || postcodeOf(b) === null || postcodeOf(a) === postcodeOf(b));

/**
 * Existing customers the row may be: the same name and, when both the row and the customer have places, a saved place
 * with the same postcode. A row or a customer with no place may be either, so the answer is the same whatever order
 * the rows were imported in.
 */
export function sameCustomers(row: ImportedCustomer, known: readonly KnownCustomer[]) {
  const name = partyMatchName(row.customer.name), postcode = row.site?.postcode.replace(/\s/gu, "").toUpperCase() ?? null;
  return known.flatMap(customer => {
    if (partyMatchName(customer.name) !== name) return [];
    if (postcode === null || !customer.places.length) return [{ customerId: customer.id, name: customer.name, postcode: customer.places[0]?.postcode ?? null }];
    const place = customer.places.find(p => p.postcode.replace(/\s/gu, "").toUpperCase() === postcode);
    return place ? [{ customerId: customer.id, name: customer.name, postcode: place.postcode }] : [];
  });
}

function readAddress(cells: { address: string; address2: string; address3: string; town: string; postcode: string },
  reasons: string[]): SiteV1 | null {
  if (!cells.address && !cells.address2 && !cells.address3 && !cells.town && !cells.postcode) return null;
  // A whole address in one cell ("12 High St, Leeds, LS1 4AB") gives the town and postcode only where their own cells are blank.
  const lines = [cells.address, cells.address2, cells.address3].flatMap(cell => cell.split(/\s*[\n,]\s*/u)).map(clean).filter(Boolean);
  let town = cells.town, postcode = cells.postcode;
  if (!postcode && lines.length && ukPostcodeV1.safeParse(lines.at(-1)!).success) postcode = lines.pop()!;
  // The last part is the town only when the whole address is in one cell, after a comma, with no number in it: "Flat 2,
  // 12 High St" is never read as a town, and nor is an Address 2 column ("High Street") when there is no Town column.
  const oneCell = !cells.address2 && !cells.address3 && /[\n,]/u.test(cells.address);
  if (!town && oneCell && lines.length > 1 && !/\p{N}/u.test(lines.at(-1)!)) town = lines.pop()!;
  // A flat or unit on its own line is the place's unit, so two flats at one address are never the same place. One inside
  // a street line, or two of them, is left for the builder.
  const units = lines.filter(line => UNIT_LINE.test(line));
  if (units.length > 1 || lines.some(line => !UNIT_LINE.test(line) && UNIT_WORD.test(line))) {
    reasons.push("The address names a flat or unit that JobGuard can't separate from the street. Put the flat or unit on its own line, or add it by hand.");
  }
  const unit = units.length === 1 ? units[0]! : null;
  if (unit) lines.splice(lines.indexOf(unit), 1);
  if (!lines.length) reasons.push("The address has no street line.");
  else if (lines.length > 4) reasons.push("The address has more than four lines.");
  else if (lines.some(line => line.length > 160)) reasons.push("An address line is longer than 160 characters.");
  if (!town) reasons.push("The address has no town. Add a Town column, or put the town after a comma.");
  else if (town.length > 160) reasons.push("The town is longer than 160 characters.");
  if (!postcode) reasons.push("The address has no postcode.");
  else if (!ukPostcodeV1.safeParse(postcode).success) reasons.push(`“${postcode}” is not a UK postcode.`);
  if (reasons.length) return null;
  const site = siteV1.safeParse({ version: "site.v1", addressLines: lines, town, postcode, ...(unit ? { unit } : {}) });
  if (!site.success) { reasons.push("JobGuard could not read this address."); return null; }
  return site.data;
}

function readRow(cells: readonly string[], at: Partial<Record<CustomerListField, number>>, width: number,
  defaults: CustomerListDefaults, practiceOnly: boolean): ImportedCustomer | { reasons: string[] } {
  const reasons: string[] = [];
  const value = (field: CustomerListField) => at[field] === undefined ? "" : (cells[at[field]!] ?? "").trim();
  if (cells.length !== width) reasons.push("This row has a different number of cells from the headings. A cell with a comma in it needs quote marks around it.");

  const name = clean(value("name"));
  if (!name) reasons.push("No name.");
  else if (name.length > 160) reasons.push("The name is longer than 160 characters.");

  const typeCell = clean(value("type")).toLowerCase();
  const type = typeCell ? TYPE_WORDS[typeCell] ?? null : defaults.type;
  if (typeCell && !type) reasons.push(`“${clean(value("type"))}” is not a kind of customer JobGuard knows, such as person or business.`);
  else if (!type) reasons.push("The list does not say if this is a person or a business. Choose one for the whole list, or add it by hand.");

  const email = clean(value("email"));
  if (email && !z.email().safeParse(email).success) reasons.push(`“${email}” is not an email address.`);
  else if (email && email.length > 320) reasons.push("The email address is too long.");
  else if (email && practiceOnly && !email.toLowerCase().endsWith(".invalid")) reasons.push("Practice firms keep made-up email addresses only, ending in .invalid.");

  const phone = clean(value("phone"));
  if (phone && (!PHONE.test(phone) || phone.replace(/\D/gu, "").length < 7 || phone.length > 40)) reasons.push(`“${phone}” is not a phone number.`);

  const site = readAddress({ address: value("address"), address2: value("address2"), address3: value("address3"),
    town: clean(value("town")), postcode: clean(value("postcode")) }, reasons);
  if (reasons.length || !type) return { reasons };
  const customer = customerV1.safeParse({ version: "customer.v1", name, type, ...(email ? { email } : {}), ...(phone ? { phone } : {}) });
  if (!customer.success) return { reasons: ["JobGuard could not read this row as a customer."] };
  return { customer: customer.data, site };
}

/**
 * Reads a pasted customer list. The first row with any text is the headings; a name column is needed. `known` is the
 * firm's customers now, for "same customer?"; `imported(rowKey)` says if the firm already imported this exact row.
 */
export function previewCustomerList(text: string, defaults: CustomerListDefaults, options: {
  known?: readonly KnownCustomer[]; imported?: (rowKey: string) => boolean; practiceOnly?: boolean } = {}): CustomerListPreview {
  if (text.length > CUSTOMER_IMPORT_MAX_CHARS) return { ok: false, problem: "too_long" };
  if (defaults.type !== null && !customerTypes.includes(defaults.type)) throw new RangeError("Unknown customer type");
  const table = splitPriceList(text);
  if (table === null) return { ok: false, problem: "unclosed_quote" };
  const [header, ...body] = table;
  if (!header) return { ok: false, problem: "empty" };
  if (body.length > CUSTOMER_IMPORT_MAX_ROWS) return { ok: false, problem: "too_many_rows" };

  const at: Partial<Record<CustomerListField, number>> = {}, columns: Partial<Record<CustomerListField, string>> = {}, ignored: string[] = [];
  for (const [index, raw] of header.cells.entries()) {
    const key = headerKey(raw);
    const field = (Object.keys(HEADERS) as CustomerListField[]).find(name => HEADERS[name].includes(key));
    if (!field) { if (raw.trim()) ignored.push(clean(raw)); continue; }
    if (at[field] !== undefined) return { ok: false, problem: "two_columns_for_one_field" };
    at[field] = index;
    columns[field] = clean(raw);
  }
  if (at.name === undefined) return { ok: false, problem: "no_name_column" };

  const read = body.map(row => ({ row, result: readRow(row.cells, at, header.cells.length, defaults, options.practiceOnly ?? false) }));
  const readable = read.flatMap(({ result }) => "customer" in result ? [result] : []);
  const rows = read.map(({ row, result }): CustomerListRow => {
    const open = (reasons: string[]): CustomerListRow => ({ line: row.line, status: "open", cells: row.cells.map(clean), reasons });
    if ("reasons" in result) return open(result.reasons);
    if (readable.some(other => other !== result && maySame(other, result))) return open(["The list gives this customer more than once. Add the right one by hand."]);
    const rowKey = customerImportRowKey(result);
    if (options.imported?.(rowKey)) return open(["This customer is already in your customers from an earlier import."]);
    return { line: row.line, status: "ready", customer: result.customer, site: result.site, rowKey, sameAs: sameCustomers(result, options.known ?? []) };
  });
  return { ok: true, columns, ignored, rows };
}

const uuid = z.guid({ error: "Invalid uuid" });
/**
 * The rows a builder confirmed from a customer list preview. `newCustomer` is the builder's answer to "same
 * customer?": a row that may be a customer the firm already has is refused unless it is true. `importId` names the
 * import; any row the firm already imported adds nothing, whatever the import.
 */
export const customerImportCommandV1 = z.strictObject({
  version: z.literal(CUSTOMER_IMPORT_VERSION),
  importId: uuid,
  rows: z.array(z.strictObject({ customer: customerV1, site: siteV1.nullable(), newCustomer: z.boolean() })).min(1).max(CUSTOMER_IMPORT_MAX_ROWS),
});
export type CustomerImportCommand = z.input<typeof customerImportCommandV1>;
