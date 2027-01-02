import { describe, expect, it } from "vitest";
import { AccountsExportRepository, accountsCsv, accountsExportLimit, accountsExportQueryV1, accountsFileName, splitForFormat, type AccountsRow, type BillRow, type InvoiceRow,
  type PaymentRow } from "./v2-accounts-export.js";

const query = { version: "accounts-export-query.v1", kind: "invoices", format: "xero", from: "2026-11-01", to: "2026-11-30" } as const;
const invoice: InvoiceRow = { kind: "invoice", number: "INV-0007", date: "2026-11-03", contact: "Alex Fictional", job: "Kitchen refit",
  netPence: "100000", taxPence: "20000", invoiceNumber: "INV-0007" };
const payment: PaymentRow = { kind: "payment", date: "2026-11-09", amountPence: "50005", contact: "Alex Fictional",
  invoiceNumber: "INV-0007", method: "bank_transfer", reference: "KITCHEN 1" };
const bill: BillRow = { kind: "bill", date: "2026-11-04", supplier: "Fictional Supplier Ltd", number: "B-12", job: "Kitchen refit", netPence: "4599" };
const lines = (csv: string) => csv.split("\r\n").slice(0, -1);

describe("V2-DF-11 accounts export query", () => {
  it("takes a real date range of up to a year, end on or after start", () => {
    expect(accountsExportQueryV1.safeParse(query).success).toBe(true);
    expect(accountsExportQueryV1.safeParse({ ...query, from: "2026-01-01", to: "2026-12-31" }).success).toBe(true);
    expect(accountsExportQueryV1.safeParse({ ...query, from: "2025-11-30" }).success).toBe(true);
    for (const bad of [{ to: "2026-10-31" }, { from: "2025-11-29" }, { to: "2026-11-31" }, { from: "2026-02-30" }, { from: "1/11/2026" },
      { kind: "quotes" }, { format: "sage" }, { extra: 1 }]) {
      expect(accountsExportQueryV1.safeParse({ ...query, ...bad }).success).toBe(false);
    }
  });
  it("names the file from the checked query only", () => {
    expect(accountsFileName(query)).toBe("jobguard-invoices-xero-2026-11-01-to-2026-11-30.csv");
  });
});

describe("V2-DF-11 accounts CSV", () => {
  it("lays an invoice out for Xero with exact pounds, VAT and UK dates", () => {
    const [header, line] = lines(accountsCsv("invoices", "xero", [invoice]));
    expect(header).toBe('"*ContactName","*InvoiceNumber","Reference","*InvoiceDate","*DueDate","*Description","*Quantity","*UnitAmount","*AccountCode","*TaxType","TaxAmount","Currency"');
    expect(line).toBe('"Alex Fictional","INV-0007","Kitchen refit","03/11/2026","03/11/2026","Invoice INV-0007: Kitchen refit","1","1000.00","200","20% (VAT on Income)","200.00","GBP"');
  });
  it("lays an invoice out for QuickBooks, and a zero-VAT invoice says No VAT", () => {
    const [, line] = lines(accountsCsv("invoices", "quickbooks", [{ ...invoice, taxPence: "0" }]));
    expect(line).toBe('"INV-0007","Alex Fictional","03/11/2026","03/11/2026","Invoice INV-0007: Kitchen refit","1","1000.00","1000.00","No VAT","0.00","GBP"');
  });
  it("shows a reversed payment as money taken back out", () => {
    const csv = lines(accountsCsv("payments", "xero", [payment, { ...payment, kind: "payment_reversal", date: "2026-11-10" }]));
    expect(csv[1]).toBe('"09/11/2026","500.05","Alex Fictional","Payment recorded by you (Bank transfer: KITCHEN 1)","INV-0007"');
    expect(csv[2]).toBe('"10/11/2026","-500.05","Alex Fictional","Payment reversed (Bank transfer: KITCHEN 1)","INV-0007"');
    expect(lines(accountsCsv("payments", "quickbooks", [payment]))[1]).toBe('"09/11/2026","Payment recorded by you (Bank transfer: KITCHEN 1) - INV-0007","500.05"');
  });
  it("gives supplier bills net only, and a supplier credit as a negative amount", () => {
    const csv = lines(accountsCsv("bills", "xero", [bill, { ...bill, kind: "supplier_credit", number: null, netPence: "5" }]));
    expect(csv[1]).toBe('"Fictional Supplier Ltd","B-12","04/11/2026","04/11/2026","Supplier bill B-12: Kitchen refit","1","45.99","310","No VAT","GBP"');
    expect(csv[2]).toBe('"Fictional Supplier Ltd","","04/11/2026","04/11/2026","Supplier credit: Kitchen refit","1","-0.05","310","No VAT","GBP"');
    expect(lines(accountsCsv("bills", "quickbooks", [bill]))[1]).toBe('"B-12","Fictional Supplier Ltd","04/11/2026","04/11/2026","Cost of sales","Supplier bill B-12: Kitchen refit","45.99","No VAT","GBP"');
  });
  it("keeps every typed word from running as a formula, even after a leading space, and escapes quotes", () => {
    const hostile = { ...invoice, contact: "=HYPERLINK(\"http://x.invalid\")", job: " +SUM(A1)", number: "@INV" };
    const [, line] = lines(accountsCsv("invoices", "xero", [hostile]));
    expect(line).toContain('"\'=HYPERLINK(""http://x.invalid"")"');
    expect(line).toContain('"\' +SUM(A1)"');
    expect(line).toContain('"\'@INV"');
    const reference = lines(accountsCsv("payments", "quickbooks", [{ ...payment, reference: "-1+1", invoiceNumber: "\tINV" }]))[1]!;
    expect(reference.startsWith('"09/11/2026","Payment recorded by you (Bank transfer: -1+1) - \tINV"')).toBe(true);
    const xero = lines(accountsCsv("payments", "xero", [{ ...payment, invoiceNumber: "-INV", contact: null }]))[1]!;
    expect(xero).toBe('"09/11/2026","500.05","Customer","Payment recorded by you (Bank transfer: KITCHEN 1)","\'-INV"');
  });
  it("an empty period is the header alone", () => {
    expect(lines(accountsCsv("bills", "quickbooks", []))).toHaveLength(1);
  });
  it("puts a credit note in the Xero sales file as a negative invoice with its own negative VAT", () => {
    const credit: InvoiceRow = { kind: "credit_note", number: "CN-0002", date: "2026-11-20", contact: "Alex Fictional", job: "Kitchen refit",
      netPence: "-25000", taxPence: "-5000", invoiceNumber: "INV-0007" };
    const [, , line] = lines(accountsCsv("invoices", "xero", [invoice, credit]));
    expect(line).toBe('"Alex Fictional","CN-0002","Kitchen refit","20/11/2026","20/11/2026","Credit note CN-0002 against invoice INV-0007: Kitchen refit","1","-250.00","200","20% (VAT on Income)","-50.00","GBP"');
  });
});

describe("V2-DF-11 what each tool's file can carry", () => {
  const credit: InvoiceRow = { ...invoice, kind: "credit_note", number: "CN-0002", netPence: "-25000", taxPence: "-5000" };
  const supplierCredit: BillRow = { ...bill, kind: "supplier_credit", number: "SC-1", netPence: "500" };
  it("Xero takes every row, credits included", () => {
    expect(splitForFormat("xero", [invoice, credit])).toEqual({ rows: [invoice, credit], leftOut: [] });
  });
  it("QuickBooks gets the invoices and bills only, and every credit is named as left out, never dropped silently", () => {
    expect(splitForFormat("quickbooks", [invoice, credit])).toEqual({ rows: [invoice],
      leftOut: [{ kind: "credit_note", number: "CN-0002", date: "2026-11-03", netPence: "-25000", taxPence: "-5000", totalPence: "-30000" }] });
    expect(splitForFormat("quickbooks", [bill, supplierCredit])).toEqual({ rows: [bill],
      leftOut: [{ kind: "supplier_credit", number: "SC-1", date: "2026-11-04", netPence: "-500", taxPence: null, totalPence: null }] });
    expect(splitForFormat("quickbooks", [payment])).toEqual({ rows: [payment], leftOut: [] });
  });
  it("caps a file at what the tool imports whole: Xero 500 lines, QuickBooks 100 documents", () => {
    expect([accountsExportLimit("invoices", "xero"), accountsExportLimit("bills", "xero"), accountsExportLimit("invoices", "quickbooks"),
      accountsExportLimit("bills", "quickbooks"), accountsExportLimit("payments", "quickbooks")]).toEqual([500, 500, 100, 100, 5000]);
  });
  // H1 EX-01: export() checks the read's own cap before QuickBooks' credits come out, and refuses a credit list too long
  // to carry in the header or enter by hand.
  class Rows extends AccountsExportRepository {
    constructor(private readonly all: AccountsRow[]) { super(null as never); }
    override async rows() { return this.all; }
  }
  const query = (format: "xero" | "quickbooks") => ({ version: "accounts-export-query.v1", kind: "invoices", format, from: "2026-11-01", to: "2026-11-30" });
  const run = (all: AccountsRow[], format: "xero" | "quickbooks") => new Rows(all).export(null as never, "session", query(format));
  const credits = (n: number) => Array.from({ length: n }, (_, i) => ({ ...credit, number: `CN-${i}` }));
  it("keeps case and punctuation in byte order while comparing digit runs numerically", async () => {
    const sale = (number: string) => ({ ...invoice, number, invoiceNumber: number });
    const input = ["INV-1", "INV-10", "INV-9", "INV_1", "inv-1"].map(sale);
    const expected = ["INV-1", "INV-9", "INV-10", "INV_1", "inv-1"].map(sale);
    expect((await run(input, "xero")).csv).toBe(accountsCsv("invoices", "xero", expected));
  });
  it("orders same-day sales numerically across 99 without changing CSV bytes or credit totals", async () => {
    const invoices = [98, 99, 100, 101].map(n => ({ ...invoice, number: `INV-${n}`, invoiceNumber: `INV-${n}`,
      netPence: String(n * 100), taxPence: String(n * 20) }));
    const notes = [99, 100].map(n => ({ ...credit, number: `CN-${n}`, invoiceNumber: `INV-${n}`,
      netPence: "-500", taxPence: "-100" }));
    const later = { ...invoice, date: "2026-11-04" };
    // The same-day rows as returned by the database's C text collation.
    const input = [notes[1]!, notes[0]!, invoices[2]!, invoices[3]!, invoices[0]!, invoices[1]!, later];
    const xero = await run(input, "xero");
    expect(xero.csv).toBe(accountsCsv("invoices", "xero", [...notes, ...invoices, later]));
    const qb = await run(input, "quickbooks");
    expect(qb.csv).toBe(accountsCsv("invoices", "quickbooks", [...invoices, later]));
    expect(qb.leftOut).toEqual(notes.map(({ number, date }) => ({
      kind: "credit_note", number, date, netPence: "-500", taxPence: "-100", totalPence: "-600",
    })));
  });
  it("refuses a QuickBooks file when the read stopped at its cap, even if the credits taken out would leave room", async () => {
    await expect(run([...credits(5000), invoice], "quickbooks")).rejects.toMatchObject({ code: "ACCOUNTS_EXPORT_TOO_MANY_ROWS", limit: 100 });
  });
  it("names up to 20 left-out credits and refuses more, never cutting the list short", async () => {
    expect((await run([invoice, ...credits(20)], "quickbooks")).leftOut).toHaveLength(20);
    await expect(run([invoice, ...credits(21)], "quickbooks")).rejects.toMatchObject({ code: "ACCOUNTS_EXPORT_TOO_MANY_CREDITS", limit: 20 });
    expect((await run([invoice, ...credits(21)], "xero")).rowCount).toBe(22);
  });
  it("still refuses more than 100 QuickBooks invoices after the credits come out", async () => {
    await expect(run([...Array.from({ length: 101 }, () => invoice), credit], "quickbooks")).rejects.toMatchObject({ code: "ACCOUNTS_EXPORT_TOO_MANY_ROWS", limit: 100 });
  });
});
