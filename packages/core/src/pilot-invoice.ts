import { z } from "zod";

// PILOT-INVOICE (V2 pilot only): the plain invoice a builder hands to their customer. Rehearsal and practice keep main's
// practice document, wording included. The document is frozen once, when the invoice is issued, and the PDF is always
// rendered from that frozen copy, so it reads the same every time. It carries no ids, hashes or raw data.

const text = z.string().trim().min(1).max(160);
const pence = z.number().int().min(0).max(1_000_000_000_000);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);

export const PILOT_INVOICE_HEADING = "Invoice";

/** The paying party's billing address, as the builder confirms it at issue: the saved site address, or another one they
 * type. Customers carry no address of their own, so Complete Works never assumes the site is where the bill goes. */
export const pilotBillingAddressV1 = z.union([
  z.strictObject({ kind: z.literal("site") }),
  z.strictObject({ kind: z.literal("other"), addressLines: z.array(text).min(1).max(4), postcode: text }),
]);
export type PilotBillingAddress = z.infer<typeof pilotBillingAddressV1>;

export const pilotInvoiceDocumentV1 = z.strictObject({
  version: z.literal("pilot-invoice.v1"),
  // SUPP-INV: "supplementary" is the invoice for extra work agreed after the final invoice.
  // CREDIT-NOTE A: "credit" is a credit note correcting one of those invoices; its figures are the amounts credited.
  kind: z.enum(["deposit", "stage", "final", "supplementary", "credit"]),
  number: z.string().regex(/^[A-Z0-9]{1,10}-[0-9]{1,9}$/u),
  issuedOn: date,
  supplyDate: date,
  supplier: z.strictObject({ name: text, addressLines: z.array(text).min(1).max(3), email: z.string().max(320).optional(),
    phone: z.string().max(80).optional() }),
  // A firm that isn't VAT-registered shows no VAT number and charges no VAT (CW-11c, Q152).
  vatNumber: z.string().regex(/^GB([0-9]{9}|[0-9]{12})$/u).nullable(),
  // A full VAT invoice shows the customer's name and address (HMRC VATREC5010); a firm that isn't registered may leave it off.
  billTo: z.strictObject({ name: text, email: z.string().trim().email().max(320),
    // A site address prints as its unit, up to four address lines and the town: up to six lines.
    address: z.strictObject({ addressLines: z.array(text).min(1).max(6), postcode: text }).optional() }),
  site: z.strictObject({ addressLines: z.array(text).min(1).max(6), postcode: text }),
  lines: z.array(z.strictObject({ description: z.string().trim().min(1).max(500), netPence: z.number().int()
    .min(-1_000_000_000_000).max(1_000_000_000_000) })).min(1).max(500),
  netPence: pence,
  taxPence: pence,
  totalPence: pence,
  // Final invoice only: the deposit and stage invoices already issued on this job, taken off what is now due.
  // CREDIT-NOTE B: an invoice credited before the final is taken off as it stands after those credit notes, named here.
  billed: z.array(z.strictObject({ number: z.string().regex(/^[A-Z0-9]{1,10}-[0-9]{1,9}$/u), issuedOn: date,
    netPence: pence, taxPence: pence, totalPence: pence,
    creditNotes: z.array(z.string().regex(/^[A-Z0-9]{1,10}-[0-9]{1,9}$/u)).min(1).max(20).optional() })).max(100),
  due: z.strictObject({ netPence: z.number().int(), taxPence: z.number().int(), totalPence: z.number().int() }),
  // Credit note only: the invoice it corrects and why.
  corrects: z.strictObject({ number: z.string().regex(/^[A-Z0-9]{1,10}-[0-9]{1,9}$/u), issuedOn: date,
    reason: z.string().trim().min(3).max(500) }).optional(),
}).superRefine((d, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  if (d.lines.reduce((sum, line) => sum + line.netPence, 0) !== d.netPence) issue("PILOT_INVOICE_LINES_NOT_NET");
  if (d.netPence + d.taxPence !== d.totalPence) issue("PILOT_INVOICE_TOTAL_MISMATCH");
  if (d.vatNumber === null && d.taxPence !== 0) issue("PILOT_INVOICE_VAT_WITHOUT_NUMBER");
  if (d.vatNumber !== null && !d.billTo.address) issue("PILOT_INVOICE_BILL_TO_ADDRESS_REQUIRED");
  // A credit note takes the VAT main's credit routine works out (its share of the invoice's own VAT), not a fresh 20%.
  if (d.kind !== "credit" && d.vatNumber !== null && d.taxPence !== Math.floor((d.netPence * 2 + 5) / 10)) issue("PILOT_INVOICE_VAT_NOT_STANDARD");
  if ((d.kind === "credit") !== (d.corrects !== undefined)) issue("PILOT_INVOICE_CREDIT_NEEDS_INVOICE");
  if (d.kind === "credit" && d.taxPence > Math.floor((d.netPence * 2 + 5) / 10) + 1) issue("PILOT_INVOICE_CREDIT_VAT_TOO_HIGH");
  if (d.kind !== "final" && d.billed.length) issue("PILOT_INVOICE_BILLED_ON_STAGE");
  if (d.billed.some(row => row.netPence + row.taxPence !== row.totalPence)) issue("PILOT_INVOICE_BILLED_TOTAL_MISMATCH");
  const less = (key: "netPence" | "taxPence" | "totalPence") => d.billed.reduce((sum, row) => sum + row[key], 0);
  if (d.due.netPence !== d.netPence - less("netPence") || d.due.taxPence !== d.taxPence - less("taxPence")
    || d.due.totalPence !== d.totalPence - less("totalPence")) issue("PILOT_INVOICE_DUE_MISMATCH");
});
export type PilotInvoiceDocument = z.infer<typeof pilotInvoiceDocumentV1>;

/** What the builder still has to fill in before an invoice can be issued in the pilot, in plain words. */
export type PilotInvoiceDetails = {
  supplierName: string | null; supplierAddressLines: readonly string[]; registered: boolean; vatNumber: string | null;
  payerName: string | null; payerEmail: string | null; siteAddressLines: readonly string[]; sitePostcode: string | null;
  /** Whether the builder confirmed the billing address at issue (the site's, or another they typed). */
  billingAddressConfirmed: boolean;
};
export function pilotInvoiceMissing(details: PilotInvoiceDetails): string[] {
  const missing: string[] = [];
  if (!details.supplierName?.trim()) missing.push("your business name");
  if (!details.supplierAddressLines.some(line => line.trim())) missing.push("your business address");
  if (details.registered && !details.vatNumber) missing.push("your VAT number");
  if (!details.payerName?.trim()) missing.push("the name of the person paying");
  if (!details.payerEmail?.trim()) missing.push("the email of the person paying");
  if (details.registered && !details.billingAddressConfirmed) missing.push("the billing address of the person paying (confirm the site address or enter another)");
  if (!details.siteAddressLines.some(line => line.trim()) || !details.sitePostcode?.trim()) missing.push("the site address");
  return missing;
}
export function pilotInvoiceMissingReason(missing: readonly string[]): string {
  return `Add ${missing.length > 1 ? `${missing.slice(0, -1).join(", ")} and ${missing.at(-1)}` : missing[0]} before issuing this invoice. Nothing was issued.`;
}

const pounds = (value: number) => `${value < 0 ? "-" : ""}£${(Math.abs(value) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ukDate = (iso: string) => { const [y, m, d] = iso.split("-"); return `${d}/${m}/${y}`; };
const kindLine = { deposit: "Deposit", stage: "Stage payment", final: "Final account", supplementary: "Extra work agreed after the final invoice",
  credit: "Correction to an invoice" } as const;
export const PILOT_CREDIT_NOTE_HEADING = "Credit note";

/** The invoice's printed rows, top to bottom. */
export function pilotInvoiceText(document: Readonly<PilotInvoiceDocument>): string[] {
  const d = pilotInvoiceDocumentV1.parse(document);
  const credit = d.kind === "credit" ? d.corrects! : null;
  const rows = [credit ? PILOT_CREDIT_NOTE_HEADING : PILOT_INVOICE_HEADING, "", d.supplier.name, ...d.supplier.addressLines];
  if (d.supplier.phone) rows.push(`Phone: ${d.supplier.phone}`);
  if (d.supplier.email) rows.push(`Email: ${d.supplier.email}`);
  if (d.vatNumber) rows.push(`VAT registration number: ${d.vatNumber}`);
  if (credit) rows.push("", `Credit note number: ${d.number}`, `Credit note date: ${ukDate(d.issuedOn)}`,
    `Corrects invoice: ${credit.number} of ${ukDate(credit.issuedOn)}`, `Date of supply (on that invoice): ${ukDate(d.supplyDate)}`,
    ...wrap(`Reason: ${credit.reason}`));
  else rows.push("", `Invoice number: ${d.number}`, `Invoice date: ${ukDate(d.issuedOn)}`, `Date of supply: ${ukDate(d.supplyDate)}`);
  rows.push(`For: ${kindLine[d.kind]}`, "", credit ? "Credited to:" : "Bill to:", d.billTo.name,
    ...(d.billTo.address ? [...d.billTo.address.addressLines, d.billTo.address.postcode] : []), d.billTo.email, "",
    "Site:", ...d.site.addressLines, d.site.postcode, "",
    d.vatNumber ? "Description | VAT rate | Amount (excluding VAT)" : "Description | Amount");
  for (const line of d.lines) rows.push(...wrap(`${line.description} | ${d.vatNumber ? "20% | " : ""}${pounds(line.netPence)}`));
  // A firm that isn't registered charges no VAT, so its totals don't mention "excluding VAT".
  if (credit) {
    // A credit note: the amounts taken off the invoice it corrects.
    if (d.vatNumber) rows.push("", `Total credited excluding VAT: ${pounds(d.netPence)}`, `VAT credited at 20%: ${pounds(d.taxPence)}`);
    else rows.push("", "No VAT (not VAT-registered)");
    rows.push(`Total credited: ${pounds(d.totalPence)}`);
    return rows;
  }
  if (d.vatNumber) rows.push("", `Total excluding VAT: ${pounds(d.netPence)}`, `VAT at 20%: ${pounds(d.taxPence)}`);
  else rows.push("", "No VAT (not VAT-registered)");
  rows.push(`Total: ${pounds(d.totalPence)}`);
  if (d.billed.length) {
    rows.push("", "Already invoiced on this job:");
    for (const row of d.billed) rows.push(...wrap(`Invoice ${row.number} of ${ukDate(row.issuedOn)}`
      + (row.creditNotes ? `, less credit note${row.creditNotes.length > 1 ? "s" : ""} ${row.creditNotes.join(", ")}` : "")
      + `: ${pounds(row.netPence)}` + (d.vatNumber ? ` + VAT ${pounds(row.taxPence)} = ${pounds(row.totalPence)}` : "")));
    if (d.vatNumber) rows.push("", `Now due excluding VAT: ${pounds(d.due.netPence)}`, `VAT now due: ${pounds(d.due.taxPence)}`);
    else rows.push("");
  }
  rows.push(`Amount due: ${pounds(d.due.totalPence)}`);
  return rows;
}

function wrap(value: string, width = 86): string[] {
  const out: string[] = [];
  let rest = value;
  while (rest.length > width) {
    const cut = rest.lastIndexOf(" ", width);
    const at = cut > 20 ? cut : width;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).trimStart();
  }
  out.push(rest);
  return out;
}
// The standard PDF fonts are Latin-1 (WinAnsi); "£" is 0xA3 there. Anything outside printable ASCII and £ prints as "?".
const pdfText = (value: string) => value.replace(/[^ -~£]/gu, "?").replace(/[\\()]/gu, match => `\\${match}`).replace(/£/gu, "\\243");

/** A plain one-or-more-page PDF of the frozen invoice. */
export function renderPilotInvoicePdf(document: Readonly<PilotInvoiceDocument>): Uint8Array {
  const rows = pilotInvoiceText(document);
  const pages = Array.from({ length: Math.ceil(rows.length / 52) }, (_, index) => rows.slice(index * 52, (index + 1) * 52));
  const objects: string[] = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  const pageIds = pages.map((_, index) => 3 + index * 2), fontId = 3 + pages.length * 2, boldId = fontId + 1;
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  pages.forEach((lines, page) => {
    const pageId = pageIds[page]!, contentId = pageId + 1;
    const body = lines.map((line, index) => page === 0 && index === 0
      ? `/F2 18 Tf (${pdfText(line)}) Tj /F1 10 Tf` : `${index ? "T* " : ""}(${pdfText(line)}) Tj`);
    const commands = ["BT /F1 10 Tf 48 790 Td 14 TL", ...body, "ET"].join("\n");
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontId} 0 R /F2 ${boldId} 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] = `<< /Length ${commands.length} >>\nstream\n${commands}\nendstream`;
  });
  objects[fontId] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objects[boldId] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let index = 1; index < objects.length; index++) {
    offsets[index] = pdf.length;
    pdf += `${index} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n `).join("\n")}\ntrailer << /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}
