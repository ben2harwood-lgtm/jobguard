import { describe, expect, it } from "vitest";
import { csvCell } from "./csv-cell.js";
import { customerImportCommandV1, customerImportRowKey, previewCustomerList } from "./customer-import.js";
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
    const [row] = ready("Customer\tSite address\nMr Bob Jones\t\"Flat 2, 12 High St, Leeds, LS1 4AB\"");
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
    const [a] = ready("Name,Postcode,Address,Town,Phone\nMr Bob  Jones,ls14ab,1 rd,leeds,07700 900123");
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
    const offer = (unit: string) => sameCustomerProposals(view, { name: "Lee Lettings", postcode: "LS1 4AB", addressLine: "12 High Street", unit });
    expect(offer("Flat 3").map(match => match.sameUnit)).toEqual([false]);
    expect(offer("").map(match => match.sameUnit)).toEqual([false]);
    expect(offer("flat 2").map(match => match.sameUnit)).toEqual([true]);
  });

  it("P2: a town comes only from a Town column or a whole address in one cell, never from Address 2", () => {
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
