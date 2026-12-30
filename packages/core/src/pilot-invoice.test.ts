import { describe, expect, it } from "vitest";
import { SYNTHETIC_INVOICE_WATERMARK } from "./customer-billing.js";
import { PILOT_CREDIT_NOTE_HEADING, PILOT_INVOICE_HEADING, pilotInvoiceDocumentV1, pilotInvoiceMissing, pilotInvoiceMissingReason, pilotInvoiceText,
  pilotInvoiceTextWidth, renderPilotInvoicePdf, type PilotInvoiceDocument } from "./pilot-invoice.js";

// PILOT-INVOICE: the plain invoice a pilot builder hands to their customer (deposit, stage and final).
const supplier = { name: "Harbour Joinery Ltd", addressLines: ["4 Quay Street", "Bristol", "BS1 4XX"], email: "office@harbour.test", phone: "0117 000 0000" };
const billTo = { name: "Sam Patel", email: "sam.patel@example.test", address: { addressLines: ["7 Elm Road", "Bristol"], postcode: "BS6 2BB" } };
const site = { addressLines: ["Flat 2", "12 Mill Lane", "Bristol"], postcode: "BS3 1AA" };
const vat = (net: number) => Math.floor((net * 2 + 5) / 10);
const deposit = (overrides: Partial<PilotInvoiceDocument> = {}): PilotInvoiceDocument => ({
  version: "pilot-invoice.v1", kind: "deposit", number: "INV-1", issuedOn: "2027-01-04", supplyDate: "2027-01-04", supplier,
  vatNumber: "GB123456789", billTo, site, lines: [{ description: "Deposit: on acceptance", netPence: 123_457 }],
  netPence: 123_457, taxPence: vat(123_457), totalPence: 123_457 + vat(123_457), billed: [],
  due: { netPence: 123_457, taxPence: vat(123_457), totalPence: 123_457 + vat(123_457) }, ...overrides });
const final = (registered = true): PilotInvoiceDocument => {
  const lines = [{ description: "Kitchen units fitted", netPence: 400_001 }, { description: "Worktops", netPence: 250_003 },
    { description: "Omit: tiling", netPence: -10_000 }];
  const net = 640_004, tax = registered ? vat(net) : 0;
  const billed = [{ number: "INV-1", issuedOn: "2027-01-04", netPence: 123_457, taxPence: registered ? vat(123_457) : 0 },
    { number: "INV-2", issuedOn: "2027-02-01", netPence: 200_001, taxPence: registered ? vat(200_001) : 0 }]
    .map(row => ({ ...row, totalPence: row.netPence + row.taxPence }));
  const less = (key: "netPence" | "taxPence" | "totalPence") => billed.reduce((sum, row) => sum + row[key], 0);
  return { version: "pilot-invoice.v1", kind: "final", number: "INV-3", issuedOn: "2027-03-01", supplyDate: "2027-02-26", supplier,
    vatNumber: registered ? "GB123456789" : null, billTo: registered ? billTo : { name: billTo.name, email: billTo.email }, site, lines, netPence: net, taxPence: tax, totalPence: net + tax, billed,
    due: { netPence: net - less("netPence"), taxPence: tax - less("taxPence"), totalPence: net + tax - less("totalPence") } };
};
const pdfString = (document: PilotInvoiceDocument) => new TextDecoder().decode(renderPilotInvoicePdf(document));

describe("PILOT-INVOICE document", () => {
  it("prints every detail a VAT invoice needs, headed Invoice, with the money to the penny", () => {
    const rows = pilotInvoiceText(final());
    expect(rows[0]).toBe(PILOT_INVOICE_HEADING);
    expect(PILOT_INVOICE_HEADING).toBe("Invoice");
    for (const row of ["Harbour Joinery Ltd", "4 Quay Street", "VAT registration number: GB123456789", "Invoice number: INV-3",
      "Invoice date: 01/03/2027", "Date of supply: 26/02/2027", "For: Final account", "Sam Patel", "7 Elm Road", "BS6 2BB",
      "sam.patel@example.test", "12 Mill Lane", "BS3 1AA", "Description | VAT rate | Amount (excluding VAT)",
      "Kitchen units fitted | 20% | £4,000.01", "Omit: tiling | 20% | -£100.00", "Total excluding VAT: £6,400.04",
      "VAT at 20%: £1,280.01", "Total: £7,680.05", "Invoice INV-1 of 04/01/2027: £1,234.57 + VAT £246.91 = £1,481.48",
      "Invoice INV-2 of 01/02/2027: £2,000.01 + VAT £400.00 = £2,400.01", "Now due excluding VAT: £3,165.46",
      "VAT now due: £633.10", "Amount due: £3,798.56"]) expect(rows).toContain(row);
  });

  it("a deposit and a stage invoice stand alone: no deductions, amount due is the total", () => {
    const rows = pilotInvoiceText(deposit());
    expect(rows).toContain("For: Deposit");
    expect(rows).toContain("Total: £1,481.48");
    expect(rows).toContain("Amount due: £1,481.48");
    expect(rows.join("\n")).not.toContain("Already invoiced");
    const stage = deposit({ kind: "stage", number: "INV-2", lines: [{ description: "Stage payment 2: first fix", netPence: 123_457 }] });
    expect(pilotInvoiceText(stage)).toContain("For: Stage payment");
    expect(() => pilotInvoiceDocumentV1.parse(deposit({ billed: final().billed }))).toThrow(/PILOT_INVOICE_BILLED_ON_STAGE/u);
  });

  it("SUPP-INV: an invoice for extra work agreed after the final invoice bills only those extras, with its own VAT and no deductions", () => {
    const extras = deposit({ kind: "supplementary", number: "INV-4", issuedOn: "2027-03-08", supplyDate: "2027-02-26",
      lines: [{ description: "Extra socket by the back door", netPence: 15_000 }], netPence: 15_000, taxPence: 3_000, totalPence: 18_000,
      due: { netPence: 15_000, taxPence: 3_000, totalPence: 18_000 } });
    const rows = pilotInvoiceText(extras);
    for (const row of ["Invoice number: INV-4", "For: Extra work agreed after the final invoice", "Extra socket by the back door | 20% | £150.00",
      "Total excluding VAT: £150.00", "VAT at 20%: £30.00", "Total: £180.00", "Amount due: £180.00"]) expect(rows).toContain(row);
    expect(rows.join("\n")).not.toContain("Already invoiced");
    expect(() => pilotInvoiceDocumentV1.parse({ ...extras, billed: final().billed })).toThrow(/PILOT_INVOICE_BILLED_ON_STAGE/u);
  });

  it("a firm that isn't VAT-registered shows no VAT and no VAT number", () => {
    const text = pilotInvoiceText(final(false)).join("\n");
    expect(text).not.toMatch(/VAT registration number|VAT at 20%|VAT now due|\+ VAT/u);
    expect(text).toContain("No VAT (not VAT-registered)");
    expect(text).toContain("Description | Amount\nKitchen units fitted | £4,000.01");
    expect(text).not.toMatch(/excluding VAT/u);
    expect(text).toContain("Total: £6,400.04");
    expect(text).toContain("Amount due: £3,165.46");
    expect(() => pilotInvoiceDocumentV1.parse({ ...final(false), taxPence: 1, totalPence: 640_005,
      due: { ...final(false).due, taxPence: 1, totalPence: 306_547 } })).toThrow(/PILOT_INVOICE_VAT_WITHOUT_NUMBER/u);
  });

  it("refuses money that does not agree to the penny", () => {
    const good = final();
    expect(() => pilotInvoiceDocumentV1.parse(good)).not.toThrow();
    expect(() => pilotInvoiceDocumentV1.parse({ ...good, netPence: good.netPence + 1, totalPence: good.totalPence + 1 })).toThrow(/LINES_NOT_NET/u);
    expect(() => pilotInvoiceDocumentV1.parse({ ...good, totalPence: good.totalPence + 1 })).toThrow(/TOTAL_MISMATCH/u);
    expect(() => pilotInvoiceDocumentV1.parse({ ...good, taxPence: good.taxPence + 1, totalPence: good.totalPence + 1 })).toThrow(/VAT_NOT_STANDARD/u);
    expect(() => pilotInvoiceDocumentV1.parse({ ...good, billTo: { name: billTo.name, email: billTo.email } })).toThrow(/BILL_TO_ADDRESS_REQUIRED/u);
    expect(() => pilotInvoiceDocumentV1.parse({ ...good, due: { ...good.due, totalPence: good.due.totalPence - 1 } })).toThrow(/DUE_MISMATCH/u);
    expect(() => pilotInvoiceDocumentV1.parse({ ...good, billed: [{ ...good.billed[0]!, totalPence: 1 }, good.billed[1]!] })).toThrow(/BILLED_TOTAL_MISMATCH/u);
  });

  it("the PDF carries no ids, hashes, JSON or practice wording", () => {
    const pdf = pdfString(final());
    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    expect(pdf).toContain("(Invoice) Tj");
    expect(pdf).toContain("(Amount due: \\2433,798.56) Tj");
    expect(pdf).not.toContain(SYNTHETIC_INVOICE_WATERMARK);
    expect(pdf).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|[0-9a-f]{32}|\{"|pilot-invoice\.v1|SYNTHETIC|practice/iu);
    const many = { ...final(), lines: Array.from({ length: 120 }, (_, index) => ({ description: `Line ${index + 1}`, netPence: index ? 0 : 640_004 })) };
    expect(pdfString(many)).toContain("/Count 4");
  });

  it("names what is missing in plain words and issues nothing", () => {
    const complete = { supplierName: "Harbour Joinery Ltd", supplierAddressLines: ["4 Quay Street"], registered: true, vatNumber: "GB123456789",
      payerName: "Sam Patel", payerEmail: "sam@example.test", siteAddressLines: ["12 Mill Lane"], sitePostcode: "BS3 1AA",
      billingAddressConfirmed: true };
    expect(pilotInvoiceMissing(complete)).toEqual([]);
    expect(pilotInvoiceMissing({ ...complete, registered: false, vatNumber: null, billingAddressConfirmed: false })).toEqual([]);
    expect(pilotInvoiceMissing({ ...complete, billingAddressConfirmed: false }))
      .toEqual(["the billing address of the person paying (confirm the site address or enter another)"]);
    const missing = pilotInvoiceMissing({ ...complete, supplierAddressLines: [" "], vatNumber: null, payerEmail: null, sitePostcode: "" });
    expect(missing).toEqual(["your business address", "your VAT number", "the email of the person paying", "the site address"]);
    expect(pilotInvoiceMissingReason(missing)).toBe("Add your business address, your VAT number, the email of the person paying and the site address before issuing this invoice. Nothing was issued.");
    expect(pilotInvoiceMissingReason(["your business name"])).toBe("Add your business name before issuing this invoice. Nothing was issued.");
  });
});

describe("PILOT-INVOICE pre-review: a long site address", () => {
  it("holds a site with a unit, four address lines and the town (six lines), and prints every line", () => {
    const long = { addressLines: ["Flat 2", "Mill House", "12 Mill Lane", "Bedminster", "South Bristol", "Bristol"], postcode: "BS3 1AA" };
    const document = deposit({ site: long, billTo: { ...billTo, address: long } });
    expect(pilotInvoiceDocumentV1.parse(document)).toEqual(document);
    const rows = pilotInvoiceText(document);
    for (const line of long.addressLines) expect(rows).toContain(line);
    expect(pilotInvoiceDocumentV1.safeParse(deposit({ site: { ...long, addressLines: [...long.addressLines, "Extra"] } })).success).toBe(false);
  });
});

// CREDIT-NOTE A: a credit note correcting a final invoice (or an invoice for extra work), in the same plain form.
const credit = (overrides: Partial<PilotInvoiceDocument> = {}): PilotInvoiceDocument => ({
  version: "pilot-invoice.v1", kind: "credit", number: "INV-4", issuedOn: "2027-03-05", supplyDate: "2027-02-26", supplier,
  vatNumber: "GB123456789", billTo, site, lines: [{ description: "Credit against invoice INV-3", netPence: 10_000 }],
  netPence: 10_000, taxPence: 2_000, totalPence: 12_000, billed: [], due: { netPence: 10_000, taxPence: 2_000, totalPence: 12_000 },
  corrects: { number: "INV-3", issuedOn: "2027-03-01", reason: "Two radiators were priced twice" }, ...overrides });

describe("CREDIT-NOTE A document", () => {
  it("is headed Credit note and names its number, date, the invoice it corrects, the reason and the amounts credited", () => {
    const rows = pilotInvoiceText(credit());
    expect(rows[0]).toBe(PILOT_CREDIT_NOTE_HEADING);
    for (const row of ["Credit note number: INV-4", "Credit note date: 05/03/2027", "Corrects invoice: INV-3 of 01/03/2027",
      "Date of supply (on that invoice): 26/02/2027", "Reason: Two radiators were priced twice", "VAT registration number: GB123456789",
      "Credited to:", "Total credited excluding VAT: £100.00", "VAT credited at 20%: £20.00", "Total credited: £120.00"]) expect(rows).toContain(row);
    expect(rows.join("\n")).not.toMatch(/Invoice number|Amount due|Bill to/u);
    expect(pdfString(credit())).toContain("/F2 18 Tf (Credit note) Tj");
  });
  it("a firm that isn't VAT-registered credits with no VAT and no VAT number", () => {
    const rows = pilotInvoiceText(credit({ vatNumber: null, billTo: { name: billTo.name, email: billTo.email }, taxPence: 0, totalPence: 10_000,
      due: { netPence: 10_000, taxPence: 0, totalPence: 10_000 } }));
    expect(rows).toContain("No VAT (not VAT-registered)");
    expect(rows).toContain("Total credited: £100.00");
    expect(rows.join("\n")).not.toMatch(/VAT registration|VAT credited/u);
  });
  it("takes the VAT main's credit routine worked out, and must name the invoice it corrects", () => {
    expect(pilotInvoiceDocumentV1.safeParse(credit({ taxPence: 2_001, totalPence: 12_001, due: { netPence: 10_000, taxPence: 2_001, totalPence: 12_001 } })).success).toBe(true);
    // Its figures must still add up.
    expect(pilotInvoiceDocumentV1.safeParse(credit({ taxPence: 2_001, totalPence: 12_000, due: { netPence: 10_000, taxPence: 2_001, totalPence: 12_000 } })).success).toBe(false);
    expect(pilotInvoiceDocumentV1.safeParse(credit({ corrects: undefined })).success).toBe(false);
    expect(pilotInvoiceDocumentV1.safeParse(deposit({ corrects: { number: "INV-3", issuedOn: "2027-03-01", reason: "No" } })).success).toBe(false);
  });
});

describe("CREDIT-NOTE B document", () => {
  it("a final invoice names the credit notes behind a stage invoice it takes off, on the amount left", () => {
    const base = final();
    const billed = [{ ...base.billed[0]!, netPence: 100_000, taxPence: 20_000, totalPence: 120_000, creditNotes: ["INV-5"] },
      { ...base.billed[1]!, creditNotes: ["INV-6", "INV-7"] }];
    const less = (key: "netPence" | "taxPence" | "totalPence") => billed.reduce((sum, row) => sum + row[key], 0);
    const document = { ...base, billed, due: { netPence: base.netPence - less("netPence"), taxPence: base.taxPence - less("taxPence"),
      totalPence: base.totalPence - less("totalPence") } };
    const rows = pilotInvoiceText(document);
    // A long line wraps onto the next, as every long line on the paper does.
    expect(rows.join(" ")).toContain("Invoice INV-1 of 04/01/2027, less credit note INV-5: £1,000.00 + VAT £200.00 = £1,200.00");
    expect(rows.join(" ")).toContain("Invoice INV-2 of 01/02/2027, less credit notes INV-6, INV-7: £2,000.01");
    expect(pilotInvoiceText(final())).toContain("Invoice INV-1 of 04/01/2027: £1,234.57 + VAT £246.91 = £1,481.48");
    expect(pilotInvoiceDocumentV1.safeParse({ ...document, billed: [{ ...billed[0]!, creditNotes: [] }, billed[1]] }).success).toBe(false);
  });
  it("a credit note of a deposit invoice is a credit note like any other", () => {
    const rows = pilotInvoiceText(credit({ lines: [{ description: "Credit against deposit invoice INV-1", netPence: 10_000 }],
      corrects: { number: "INV-1", issuedOn: "2027-01-04", reason: "Deposit was meant to be £900" } }));
    expect(rows).toContain("Corrects invoice: INV-1 of 04/01/2027");
    expect(rows).toContain("Credit against deposit invoice INV-1 | 20% | £100.00");
  });
});

// Codex BA24: whole account £400.08 + £80.02; three stages of £100.02 + £20.00 each taken off; the final invoice's £100.02
// left carries £20.02 VAT. A full credit takes exactly that, and its paper parses and prints.
describe("CREDIT-NOTE A: a full credit after several rounded stage deductions", () => {
  it("a credit of £100.02 + £20.02 is a valid credit note and its PDF renders", () => {
    const document = credit({ lines: [{ description: "Credit for INV-3", netPence: 10_002 }], netPence: 10_002, taxPence: 2_002,
      totalPence: 12_004, due: { netPence: 10_002, taxPence: 2_002, totalPence: 12_004 } });
    expect(pilotInvoiceDocumentV1.safeParse(document).success).toBe(true);
    const pdf = pdfString(document);
    expect(pdf).toContain("VAT credited at 20%: \\24320.02");
  });
});

// Codex BA18: the PDF's lines are measured, not counted, and each line's amount has its own right-hand column.
describe("PILOT-INVOICE PDF layout", () => {
  const placed = (pdf: string) => [...pdf.matchAll(/1 0 0 1 ([\d.]+) ([\d.]+) Tm (?:\/F2 18 Tf )?\(((?:[^()\\]|\\.)*)\) Tj/gu)]
    .map(([, x, y, raw]) => ({ x: Number(x), y: Number(y), text: raw!.replace(/\\([0-7]{3})/gu, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))).replace(/\\(.)/gu, "$1") }));
  const wide = "W".repeat(60), big = 999_999_999;
  const document = () => deposit({ lines: [{ description: `${wide} | 20% | £1.00 then more words to wrap onto further lines`, netPence: big }],
    netPence: big, taxPence: vat(big), totalPence: big + vat(big), due: { netPence: big, taxPence: vat(big), totalPence: big + vat(big) } });

  it("measures Helvetica's real widths", () => {
    expect(pilotInvoiceTextWidth("W")).toBeCloseTo(9.44);
    expect(pilotInvoiceTextWidth("il")).toBeCloseTo(4.44);
    expect(pilotInvoiceTextWidth("£1")).toBeCloseTo(11.12);
  });

  it("a description of wide letters wraps inside its column, and the amount stays whole on the page, right-aligned", () => {
    const rows = placed(pdfString(document()));
    expect(rows.length).toBeGreaterThan(20);
    for (const row of rows.slice(1)) expect(row.x + pilotInvoiceTextWidth(row.text)).toBeLessThanOrEqual(547.01);
    const amount = rows.find(row => row.text === "20%   £9,999,999.99")!;
    expect(amount).toBeDefined();
    expect(amount.x + pilotInvoiceTextWidth(amount.text)).toBeCloseTo(547, 1);
    // The description's first line on the amount's row ends before the amount begins.
    const beside = rows.find(row => row.y === amount.y && row.x === 48)!;
    expect(beside.text.startsWith("W")).toBe(true);
    expect(48 + pilotInvoiceTextWidth(beside.text)).toBeLessThan(amount.x);
    // Nothing is lost: every W and every word is printed.
    expect(rows.map(row => row.text).join("").split("W").length - 1).toBe(60);
    expect(rows.some(row => row.text.endsWith("further lines"))).toBe(true);
  });

  it("prints accented names and curly apostrophes as themselves", () => {
    const named = deposit({ billTo: { ...billTo, name: "José O’Connor" } });
    const pdf = pdfString(named);
    expect(pdf).toContain("(Jos\\351 O\\222Connor) Tj");
    expect(placed(pdf).some(row => row.text === "José O\u0092Connor")).toBe(true);
  });
});

