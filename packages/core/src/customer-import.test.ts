import { describe, expect, it } from "vitest";
import { csvCell } from "./csv-cell.js";
import { unusedImportV1, customerImportCommandV1, customerImportRowKey, normaliseImportEmail, previewCustomerList } from "./customer-import.js";
import { sameCustomerProposals } from "./job-parties.js";

const person = { type: "person" as const };
const ready = (text: string, options: Parameters<typeof previewCustomerList>[2] = {}) => {
  const preview = previewCustomerList(text, person, options);
  if (!preview.ok) throw new Error(preview.problem);
  return preview.rows;
};

describe("Q151 customer list import", () => {
  it("reads a CSV export with separate address columns", () => {
    const [row] = ready("Name,Phone,Email,Address 1,Town,Postcode\nJane Smith,07700 900123,jane@example.invalid,12 High Street,Leeds,ls1 4ab");
    expect(row).toMatchObject({ status: "ready", sameAs: [],
      customer: { version: "customer.v1", name: "Jane Smith", type: "person", phone: "07700 900123", email: "jane@example.invalid" },
      site: { version: "site.v1", addressLines: ["12 High Street"], town: "Leeds", postcode: "LS1 4AB" } });
  });

  it("reads a whole address in one quoted cell, and a tab-separated paste", () => {
    const [row] = ready("Customer\tSite address\tTown\nMr Bob Jones\t\"Flat 2, 12 High St, LS1 4AB\"\tLeeds");
    expect(row).toMatchObject({ status: "ready", site: { addressLines: ["12 High St"], unit: "Flat 2", town: "Leeds", postcode: "LS1 4AB" } });
  });

  it("keeps a customer with no address, as a customer only", () => {
    expect(ready("Name,Phone\nAcme Lettings,01632 960123")[0]).toMatchObject({ status: "ready", site: null });
  });

  it("leaves unreadable or partial rows open with a plain reason, never guessed", () => {
    const rows = ready([
      "Name,Address,Postcode,Phone,Email,Type",
      ",1 Road,LS1 4AB,,,",
      "No Postcode,\"1 Road, Leeds\",,,,",
      "Bad Postcode,\"1 Road, Leeds\",XX1,,,",
      "Number Town,\"Flat 2, 12 High St\",LS1 4AB,,,",
      "Bad Phone,,,call me,,",
      "Real Email,,,,someone@gmail.com,",
      "Odd Type,,,,,spaceship",
      "Too,Many,Cells,,,,,",
    ].join("\n"), { practiceOnly: true });
    expect(rows.map(row => row.status)).toEqual(Array(8).fill("open"));
    const reasons = rows.map(row => row.status === "open" ? row.reasons.join(" ") : "");
    expect(reasons[0]).toContain("No name.");
    expect(reasons[1]).toContain("no postcode");
    expect(reasons[2]).toContain("is not a UK postcode");
    expect(reasons[3]).toContain("no town");
    expect(reasons[4]).toContain("is not a phone number");
    expect(reasons[5]).toContain("ending in .invalid");
    expect(reasons[6]).toContain("is not a kind of customer");
    expect(reasons[7]).toContain("different number of cells");
  });

  it("asks for a type for the whole list when the list does not say", () => {
    const preview = previewCustomerList("Name\nJane", { type: null });
    expect(preview.ok && preview.rows[0]).toMatchObject({ status: "open", reasons: [expect.stringContaining("person or a business")] });
  });

  it("keeps a formula-like cell as plain text, and an export escapes it", () => {
    const [row] = ready("Name\n=HYPERLINK(\"http://x\")");
    expect(row).toMatchObject({ status: "ready", customer: { name: "=HYPERLINK(\"http://x\")" } });
    expect(csvCell(row!.status === "ready" ? row!.customer.name : "")).toBe("\"'=HYPERLINK(\"\"http://x\"\")\"");
  });

  it("asks \"same customer?\" for a name the firm already has at that postcode, and never merges", () => {
    const known = [{ id: "7d0f8b8e-1c1a-4c3b-9a55-1b2c3d4e5f60", name: "Mrs Jane Smith", places: [{ postcode: "LS1 4AB", addressLine: "12 High Street" }] }];
    const [same, elsewhere] = ready("Name,Address,Town,Postcode\njane smith,1 Other Rd,Leeds,LS1 4AB\nJane Smith,1 Other Rd,York,YO1 7HH", { known });
    expect(same).toMatchObject({ status: "ready", sameAs: [{ customerId: known[0]!.id, postcode: "LS1 4AB" }] });
    expect(elsewhere).toMatchObject({ status: "ready", sameAs: [] });
  });

  it("leaves a customer the list gives twice open, and a row already imported open", () => {
    const rows = ready("Name,Postcode,Address,Town\nJane,LS1 4AB,1 Rd,Leeds\nJane,LS1 4AB,1 Rd,Leeds\nBob,LS1 4AB,1 Rd,Leeds");
    expect(rows.map(row => row.status)).toEqual(["open", "open", "ready"]);
    const key = rows[2]!.status === "ready" ? rows[2]!.rowKey : "";
    const again = ready("Name,Postcode,Address,Town\nBob,LS1 4AB,1 Rd,Leeds", { imported: rowKey => rowKey === key });
    expect(again[0]).toMatchObject({ status: "open", reasons: [expect.stringContaining("earlier import")] });
  });

  it("gives the same row the same key however it is spaced or cased", () => {
    const [a] = ready("Name,Postcode,Address,Town,Phone\nBob  Jones,ls14ab,1 rd,leeds,07700 900123");
    const [b] = ready("Name,Postcode,Address,Town,Phone\nbob jones,LS1 4AB,1 RD,Leeds,07700900123");
    expect(a!.status === "ready" && b!.status === "ready" && a!.rowKey === b!.rowKey).toBe(true);
    expect(customerImportRowKey({ customer: { version: "customer.v1", name: "Bob", type: "person" }, site: null }))
      .not.toBe(customerImportRowKey({ customer: { version: "customer.v1", name: "Bob", type: "person", phone: "07700900123" }, site: null }));
  });

  // #1374 desktop Codex at 4fa85d3 (7636790248).
  it("P1: keeps a flat or unit as the place's unit, so Flat 2 and Flat 3 are never the same place", () => {
    const rows = ready([
      "Name,Address 1,Address 2,Town,Postcode",
      "Lee Lettings,Flat 2,12 High Street,Leeds,LS1 4AB",
      "Lee Lettings Two,Unit 3B,12 High Street,Leeds,LS1 4AB",
      "Unclear Flat,Flat 2 12 High Street,,Leeds,LS1 4AB",
      "Two Flats,Flat 2,Flat 3,Leeds,LS1 4AB",
    ].join("\n"));
    expect(rows[0]).toMatchObject({ status: "ready", site: { addressLines: ["12 High Street"], unit: "Flat 2" } });
    expect(rows[1]).toMatchObject({ status: "ready", site: { addressLines: ["12 High Street"], unit: "Unit 3B" } });
    // A flat inside the street line, or two flats, is left for the builder: never read as one place.
    expect(rows[2]).toMatchObject({ status: "open", reasons: [expect.stringContaining("flat or unit")] });
    expect(rows[3]).toMatchObject({ status: "open", reasons: [expect.stringContaining("flat or unit")] });
  });

  it("P1: an imported Flat 2 is offered on a new job, but its place is reused only for Flat 2", () => {
    const [row] = ready("Name,Address 1,Address 2,Town,Postcode\nLee Lettings,Flat 2,12 High Street,Leeds,LS1 4AB");
    if (row!.status !== "ready" || !row!.site) throw new Error("not ready");
    const customerId = "7d0f8b8e-1c1a-4c3b-9a55-1b2c3d4e5f60", siteId = "7d0f8b8e-1c1a-4c3b-9a55-1b2c3d4e5f61";
    const view = { currentIds: null, pairs: [{ customerId, siteId }],
      customers: [{ id: customerId, revisionId: customerId, revision: 1, customer: row!.customer }],
      sites: [{ id: siteId, revisionId: siteId, site: row!.site, matchKey: "" }] } as unknown as Parameters<typeof sameCustomerProposals>[0];
    const offer = (unit: string) => sameCustomerProposals(view, { name: "Lee Lettings", postcode: "LS1 4AB", addressLine: "12 High Street", town: "Leeds", unit });
    expect(offer("Flat 3").map(match => match.sameUnit)).toEqual([false]);
    expect(offer("").map(match => match.sameUnit)).toEqual([false]);
    expect(offer("flat 2").map(match => match.sameUnit)).toEqual([true]);
  });

  it("P2: a town comes only from a Town column, never from Address 2", () => {
    const [row] = ready("Name,Address 1,Address 2,Postcode\nJane,Flat 2,High Street,LS1 4AB");
    expect(row).toMatchObject({ status: "open", reasons: [expect.stringContaining("no town")] });
  });

  it("P2: the same customer is asked about whatever order the rows come in", () => {
    const phoneOnly = "Jane Smith,07700 900123,,,", withPlace = "Jane Smith,07700 900123,12 High St,Leeds,LS1 4AB";
    const head = "Name,Phone,Address,Town,Postcode";
    // In one list, both orders: neither row is added on its own.
    for (const body of [[phoneOnly, withPlace], [withPlace, phoneOnly]]) {
      expect(ready([head, ...body].join("\n")).map(row => row.status)).toEqual(["open", "open"]);
    }
    // Across two imports, both orders: the second is ready only after the builder says it is new.
    const known = (places: { postcode: string; addressLine: string }[]) => [{ id: "c1", name: "Jane Smith", places }];
    expect(ready(`${head}\n${withPlace}`, { known: known([]) })[0]).toMatchObject({ status: "ready", sameAs: [{ customerId: "c1" }] });
    expect(ready(`${head}\n${phoneOnly}`, { known: known([{ postcode: "LS1 4AB", addressLine: "12 High St" }]) })[0])
      .toMatchObject({ status: "ready", sameAs: [{ customerId: "c1" }] });
  });

  it("P2: a person and a business with the same details are different rows", () => {
    const [a] = ready("Name,Type,Phone\nSam Taylor,person,07700 900123");
    const [b] = ready("Name,Type,Phone\nSam Taylor,business,07700 900123");
    expect(a!.status === "ready" && b!.status === "ready" && a!.rowKey !== b!.rowKey).toBe(true);
  });

  // #1374 desktop Codex at aa3234aa (7638456956).
  it("round 2 P1: a lettered flat inside the street line is left open, and a Flat or Unit column is kept as the unit", () => {
    const rows = ready([
      "Name,Flat,Address,Town,Postcode",
      "Lettered Flat,,Flat A 12 High Street,Leeds,LS1 4AB",
      "Apartment Bee,,Apt B 12 High Street,Leeds,LS1 4AB",
      "Column Flat A,Flat A,12 High Street,Leeds,LS1 4AB",
      "Column Flat B,Flat B,12 High Street,Leeds,LS1 4AB",
      "Bare Letter,C,12 High Street,Leeds,LS1 4AB",
      "Two Places,Flat D,\"Flat E, 12 High Street\",Leeds,LS1 4AB",
      "Flat Lane,,1 Flat Lane,Leeds,LS1 4AB",
    ].join("\n"));
    expect(rows[0]).toMatchObject({ status: "open", reasons: [expect.stringContaining("flat or unit")] });
    expect(rows[1]).toMatchObject({ status: "open", reasons: [expect.stringContaining("flat or unit")] });
    expect(rows[2]).toMatchObject({ status: "ready", site: { addressLines: ["12 High Street"], unit: "Flat A" } });
    expect(rows[3]).toMatchObject({ status: "ready", site: { addressLines: ["12 High Street"], unit: "Flat B" } });
    expect(rows[4]).toMatchObject({ status: "ready", site: { unit: "C" } });
    expect(rows[5]).toMatchObject({ status: "open", reasons: [expect.stringContaining("flat or unit")] });
    expect(rows[6]).toMatchObject({ status: "ready", site: { addressLines: ["1 Flat Lane"] } });
    const key = (row: (typeof rows)[number]) => row.status === "ready" ? row.rowKey : "";
    expect(key(rows[2]!)).not.toBe(key(rows[3]!));
  });

  it("round 2 P2: titles and punctuation keep two customers apart in the replay key", () => {
    const [mr] = ready("Name,Address,Town,Postcode\nMr J Smith,1 Rd,Leeds,LS1 4AB");
    const [mrs] = ready("Name,Address,Town,Postcode\nMrs J Smith,1 Rd,Leeds,LS1 4AB");
    const [dotted] = ready("Name,Address,Town,Postcode\nMr J. Smith,1 Rd,Leeds,LS1 4AB");
    const key = (row: typeof mr) => row!.status === "ready" ? row!.rowKey : "";
    expect(key(mr)).not.toBe(key(mrs));
    expect(key(mr)).not.toBe(key(dotted));
    // "Same customer?" stays loose: Mrs J Smith is still offered as maybe Mr J Smith.
    const known = [{ id: "c1", name: "Mr J Smith", places: [{ postcode: "LS1 4AB", addressLine: "1 Rd" }] }];
    expect(ready("Name,Address,Town,Postcode\nMrs J Smith,1 Rd,Leeds,LS1 4AB", { known })[0]).toMatchObject({ sameAs: [{ customerId: "c1" }] });
  });

  it("round 2 P2: a town is never guessed from a one-cell address, such as a named house", () => {
    const [row] = ready("Name,Address\nRose,\"Rose Cottage, High Street, LS1 4AB\"");
    expect(row).toMatchObject({ status: "open", reasons: [expect.stringContaining("no town")] });
  });

  it("round 2 P2: an email's domain is kept in lower case, so the job form takes it unchanged", () => {
    const [row] = ready("Name,Email\nJane,Jane@EXAMPLE.INVALID", { practiceOnly: true });
    expect(row).toMatchObject({ status: "ready", customer: { email: "Jane@example.invalid" } });
    expect(normaliseImportEmail("Jane@EXAMPLE.INVALID")).toBe("Jane@example.invalid");
  });

  // #1374 desktop Codex at 4e3217d5 (7639149544).
  it("round 3: a letter-and-number flat inside the street line is left open", () => {
    const [a1, a2] = ready("Name,Address,Town,Postcode\nFlat Ay,Flat A1 12 High Street,Leeds,LS1 4AB\nApt Bee,Apartment 2B 12 High Street,Leeds,LS1 4AB");
    expect(a1).toMatchObject({ status: "open", reasons: [expect.stringContaining("flat or unit")] });
    expect(a2).toMatchObject({ status: "open", reasons: [expect.stringContaining("flat or unit")] });
  });

  it("round 3: a Flat/Unit heading is read either way round, so flats that differ only by unit are two rows", () => {
    const key = (text: string) => { const [row] = ready(text); return row!.status === "ready" ? row!.rowKey : "open"; };
    const a = key("Name,Flat/Unit,Address,Town,Postcode\nLee Lettings,Flat A,12 High Street,Leeds,LS1 4AB");
    const b = key("Name,Unit / Flat,Address,Town,Postcode\nLee Lettings,Flat B,12 High Street,Leeds,LS1 4AB");
    expect(a).not.toBe("open");
    expect(b).not.toBe("open");
    expect(a).not.toBe(b);
  });

  it("round 3: a postcode in the address must match the Postcode column", () => {
    const [same, clash] = ready("Name,Address,Town,Postcode\nSame,\"12 High Street, LS1 4AB\",Leeds,ls1 4ab\nClash,\"12 High Street, LS1 4AB\",Leeds,LS1 4AD");
    expect(same).toMatchObject({ status: "ready", site: { addressLines: ["12 High Street"], postcode: "LS1 4AB" } });
    expect(clash).toMatchObject({ status: "open", reasons: [expect.stringContaining("two postcodes")] });
  });

  it("round 3 (narrowed in round 4): a saved place is reused only when the whole typed address is the saved one", () => {
    const [row] = ready("Name,Address,Town,Postcode\nLee Lettings,12 High Street,Leeds,LS1 4AB");
    if (row!.status !== "ready" || !row!.site) throw new Error("not ready");
    const customerId = "7d0f8b8e-1c1a-4c3b-9a55-1b2c3d4e5f60", siteId = "7d0f8b8e-1c1a-4c3b-9a55-1b2c3d4e5f61";
    const view = { currentIds: null, pairs: [{ customerId, siteId }],
      customers: [{ id: customerId, revisionId: customerId, revision: 1, customer: row!.customer }],
      sites: [{ id: siteId, revisionId: siteId, site: row!.site, matchKey: "" }] } as unknown as Parameters<typeof sameCustomerProposals>[0];
    const offer = (addressLine: string) => sameCustomerProposals(view, { name: "Lee Lettings", postcode: "LS1 4AB", addressLine, town: "Leeds", unit: "" });
    expect(offer("14 High Street").map(match => match.sameUnit)).toEqual([false]);
    expect(offer("12  high street").map(match => match.sameUnit)).toEqual([true]);
    expect(offer("").map(match => match.sameUnit)).toEqual([false]);
  });

  it("round 4: a postcode inside the street line with no comma leaves the row open, never split by guesswork", () => {
    const rows = ready("Name,Address,Town,Postcode\nJane Smith,12 High Street LS1 4AB,Leeds,LS1 4AB\nJo Smith,12 High Street LS1 4AB,Leeds,LS1 4AD\nJim Smith,12 High Street ls14ab,Leeds,");
    for (const row of rows) expect(row).toMatchObject({ status: "open", reasons: expect.arrayContaining([expect.stringContaining("seems to end with a postcode")]) });
  });
  it("round 4: a line starting with a flat word that isn't a plain flat (Flat Lane, Studio Cottage) leaves the row open", () => {
    const rows = ready("Name,Address,Address 2,Town,Postcode\nJane Smith,Rose Cottage,Flat Lane,Leeds,LS1 4AB\nJo Smith,Flat A1,12 High St,Leeds,LS1 4AB\nJim Smith,Studio Cottage,Mill Road,Leeds,LS1 4AB\nJen Smith,1 Flat Lane,,Leeds,LS1 4AB");
    expect(rows[0]).toMatchObject({ status: "open", reasons: [expect.stringContaining("flat or unit")] });
    expect(rows[1]).toMatchObject({ status: "ready", site: { addressLines: ["12 High St"], unit: "Flat A1" } });
    expect(rows[2]).toMatchObject({ status: "open" });
    expect(rows[3]).toMatchObject({ status: "ready", site: { addressLines: ["1 Flat Lane"] } });
  });
  it("follow-up P2-1: a flat on its own line never hides the address's postcode, so two postcodes leave the row open", () => {
    const rows = ready("Name,Address,Address 2,Town,Postcode\nJane Smith,\"12 High Street, LS1 4AB\",Flat 2,Leeds,LS1 4AD\nJo Smith,12 High Street LS1 4AB,Flat 2,Leeds,LS1 4AD\nJim Smith,\"12 High Street, LS1 4AB\",Flat 2,Leeds,LS1 4AB\nJen Smith,\"12 High Street, LS1 4AB, Rose Court\",,Leeds,LS1 4AB");
    expect(rows[0]).toMatchObject({ status: "open", reasons: expect.arrayContaining([expect.stringContaining("two postcodes")]) });
    expect(rows[1]).toMatchObject({ status: "open", reasons: expect.arrayContaining([expect.stringContaining("seems to end with a postcode")]) });
    expect(rows[2]).toMatchObject({ status: "ready", site: { addressLines: ["12 High Street"], unit: "Flat 2", postcode: "LS1 4AB" } });
    expect(rows[3]).toMatchObject({ status: "open", reasons: expect.arrayContaining([expect.stringContaining("in the middle")]) });
  });

  it("follow-up P3-5: a blank first address line never reuses a saved place, even with the street under more lines", () => {
    const [row] = ready("Name,Address,Town,Postcode\nLee Lettings,12 High Street,Leeds,LS1 4AB");
    if (row!.status !== "ready" || !row!.site) throw new Error("not ready");
    const customerId = "7d0f8b8e-1c1a-4c3b-9a55-1b2c3d4e5f60", siteId = "7d0f8b8e-1c1a-4c3b-9a55-1b2c3d4e5f61";
    const view = { currentIds: null, pairs: [{ customerId, siteId }],
      customers: [{ id: customerId, revisionId: customerId, revision: 1, customer: row!.customer }],
      sites: [{ id: siteId, revisionId: siteId, site: row!.site, matchKey: "" }] } as unknown as Parameters<typeof sameCustomerProposals>[0];
    const offer = (addressLine: string, moreLines: string[]) => sameCustomerProposals(view, { name: "Lee Lettings", postcode: "LS1 4AB", addressLine, moreLines, town: "Leeds", unit: "" });
    expect(offer("", ["12 High Street"]).map(match => match.sameUnit)).toEqual([false]);
    expect(offer("12 High Street", []).map(match => match.sameUnit)).toEqual([true]);
    expect(offer("12 High Street", ["Rose Court"]).map(match => match.sameUnit)).toEqual([false]);
  });

  it("refuses lists it cannot read safely", () => {
    expect(previewCustomerList("", person)).toEqual({ ok: false, problem: "empty" });
    expect(previewCustomerList("Phone\n123", person)).toEqual({ ok: false, problem: "no_name_column" });
    expect(previewCustomerList("Address,Site address,Name\na,b,c", person)).toEqual({ ok: false, problem: "two_columns_for_one_field" });
    expect(previewCustomerList("Name\n\"Jane", person)).toEqual({ ok: false, problem: "unclosed_quote" });
    expect(previewCustomerList(`Name\n${"x\n".repeat(501)}`, person)).toEqual({ ok: false, problem: "too_many_rows" });
    expect(previewCustomerList("x".repeat(200_001), person)).toEqual({ ok: false, problem: "too_long" });
  });

  it("checks the confirm command strictly", () => {
    const row = { customer: { version: "customer.v1", name: "Jane", type: "person" }, site: null, newCustomer: false };
    expect(customerImportCommandV1.safeParse({ version: "customer-import.v1", importId: "7d0f8b8e-1c1a-4c3b-9a55-1b2c3d4e5f60", rows: [row] }).success).toBe(true);
    expect(customerImportCommandV1.safeParse({ version: "customer-import.v1", importId: "7d0f8b8e-1c1a-4c3b-9a55-1b2c3d4e5f60", rows: [] }).success).toBe(false);
    expect(customerImportCommandV1.safeParse({ version: "customer-import.v1", importId: "x", rows: [row], extra: 1 }).success).toBe(false);
  });
});

describe("Q-06 unused imports", () => {
  it("requires the saved revision and practice contacts, and refuses caller-supplied ownership or expiry", () => {
    const base = { version: "unused-import.v1", commandId: crypto.randomUUID(), customerId: crypto.randomUUID(), expectedRevision: 1 };
    const edit = { ...base, action: "edit", customer: { version: "customer.v1", name: "Test", type: "person" }, site: null };
    expect(unusedImportV1.safeParse(edit).success).toBe(true);
    expect(unusedImportV1.safeParse({ ...base, action: "remove" }).success).toBe(true);
    for (const extra of [{ expectedRevision: 0 }, { expectedRevision: undefined }, { firm: "other" }, { action: "expire" },
      { customer: { ...edit.customer, email: "test@example.com" } }, { site: {} }, { action: "remove" }]) {
      expect(unusedImportV1.safeParse({ ...edit, ...extra }).success).toBe(false);
    }
  });
});
