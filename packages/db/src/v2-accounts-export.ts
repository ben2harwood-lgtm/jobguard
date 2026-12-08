import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { csvCell } from "@jobguard/core";
import { withTenant, type VerifiedTenantContext } from "./tenant-context.js";

// A calendar date that exists (2026-02-30 is refused), as YYYY-MM-DD.
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u)
  .refine(value => { const date = new Date(`${value}T00:00:00Z`); return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value); });
const dayMs = 86_400_000;
export const ACCOUNTS_EXPORT_MAX_DAYS = 366;
export const ACCOUNTS_EXPORT_MAX_ROWS = 5000;

/**
 * V2-DF-11. One CSV of the signed-in firm's issued invoices, recorded payments or confirmed supplier bills for a date range,
 * laid out for Xero's or QuickBooks' own import. Read only: nothing is sent to either, and nothing is written.
 */
export const accountsExportQueryV1 = z.strictObject({
  version: z.literal("accounts-export-query.v1"),
  kind: z.enum(["invoices", "payments", "bills"]),
  format: z.enum(["xero", "quickbooks"]),
  from: isoDate,
  to: isoDate,
}).refine(({ from, to }) => {
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / dayMs;
  return days >= 0 && days < ACCOUNTS_EXPORT_MAX_DAYS;
});
export type AccountsExportQuery = z.infer<typeof accountsExportQueryV1>;
export type AccountsExportKind = AccountsExportQuery["kind"];
export type AccountsExportFormat = AccountsExportQuery["format"];

export class AccountsExportError extends Error {
  constructor(readonly code: "ACCOUNTS_EXPORT_INVALID" | "ACCOUNTS_EXPORT_TOO_MANY_ROWS" | "ACCOUNTS_EXPORT_BUILDER_REQUIRED") {
    super(code);
  }
}

export type InvoiceRow = { kind: "invoice"; number: string; date: string; contact: string | null; job: string;
  netPence: string; taxPence: string; totalPence: string };
export type PaymentRow = { kind: "payment" | "payment_reversal"; date: string; amountPence: string; contact: string | null;
  invoiceNumber: string; method: string; reference: string };
export type BillRow = { kind: "bill" | "supplier_credit"; date: string; supplier: string; number: string | null; job: string;
  netPence: string };
export type AccountsRow = InvoiceRow | PaymentRow | BillRow;

/** Pence as pounds with two places, from the stored whole number. Never text a person typed, so never a formula. */
function pounds(pence: string | bigint, negate = false) {
  let value = BigInt(pence);
  if (negate) value = -value;
  const sign = value < 0n ? "-" : "";
  const abs = value < 0n ? -value : value;
  return `"${sign}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}"`;
}
/** DD/MM/YYYY, the UK date both Xero and QuickBooks read. */
const ukDate = (date: string) => `${date.slice(8, 10)}/${date.slice(5, 7)}/${date.slice(0, 4)}`;
/** Every word from the record goes through the space-aware formula guard (main's billing rule plus a leading space). */
const text = (value: string | null | undefined) => csvCell(value ?? "");
const methods: Record<string, string> = {
  bank_transfer: "Bank transfer", cash: "Cash", card_elsewhere: "Card", cheque: "Cheque", other: "Other",
};
const vatOnIncome = (row: InvoiceRow, format: AccountsExportFormat) => BigInt(row.taxPence) > 0n
  ? (format === "xero" ? "20% (VAT on Income)" : "20.0% S") : "No VAT";
const fallbackContact = "Customer";

type Layout = { header: string[]; line: (row: never) => string[] };
const layouts: Record<AccountsExportKind, Record<AccountsExportFormat, Layout>> = {
  invoices: {
    // Xero's sales invoice import. 200 is Xero's standard Sales account; the due date is left for Xero's own terms.
    xero: { header: ["*ContactName", "*InvoiceNumber", "Reference", "*InvoiceDate", "*DueDate", "*Description", "*Quantity",
      "*UnitAmount", "*AccountCode", "*TaxType", "TaxAmount", "Currency"],
    line: (row: InvoiceRow) => [text(row.contact ?? fallbackContact), text(row.number), text(row.job), text(ukDate(row.date)), text(""),
      text(`Invoice ${row.number}: ${row.job}`), '"1"', pounds(row.netPence), '"200"', text(vatOnIncome(row, "xero")),
      pounds(row.taxPence), '"GBP"'] },
    quickbooks: { header: ["InvoiceNo", "Customer", "InvoiceDate", "DueDate", "ItemDescription", "ItemQuantity", "ItemRate",
      "ItemAmount", "ItemTaxCode", "ItemTaxAmount", "Currency"],
    line: (row: InvoiceRow) => [text(row.number), text(row.contact ?? fallbackContact), text(ukDate(row.date)), text(""),
      text(`Invoice ${row.number}: ${row.job}`), '"1"', pounds(row.netPence), pounds(row.netPence),
      text(vatOnIncome(row, "quickbooks")), pounds(row.taxPence), '"GBP"'] },
  },
  payments: {
    // A bank-statement style file each tool can match against its invoices. A reversal is the payment taken back out.
    xero: { header: ["*Date", "*Amount", "Payee", "Description", "Reference"],
      line: (row: PaymentRow) => [text(ukDate(row.date)), pounds(row.amountPence, row.kind === "payment_reversal"),
        text(row.contact ?? fallbackContact), text(paymentWords(row)), text(row.invoiceNumber)] },
    quickbooks: { header: ["Date", "Description", "Amount"],
      line: (row: PaymentRow) => [text(ukDate(row.date)), text(`${paymentWords(row)} · ${row.invoiceNumber}`),
        pounds(row.amountPence, row.kind === "payment_reversal")] },
  },
  bills: {
    // Net only: JobGuard keeps the confirmed net of a supplier bill, not its VAT. 310 is Xero's standard Cost of Goods Sold.
    xero: { header: ["*ContactName", "*InvoiceNumber", "*InvoiceDate", "*DueDate", "*Description", "*Quantity", "*UnitAmount",
      "*AccountCode", "*TaxType", "Currency"],
    line: (row: BillRow) => [text(row.supplier), text(row.number ?? ""), text(ukDate(row.date)), text(""), text(billWords(row)), '"1"',
      pounds(row.netPence, row.kind === "supplier_credit"), '"310"', text("No VAT"), '"GBP"'] },
    quickbooks: { header: ["BillNo", "Supplier", "BillDate", "DueDate", "Account", "LineDescription", "LineAmount", "LineTaxCode",
      "Currency"],
    line: (row: BillRow) => [text(row.number ?? ""), text(row.supplier), text(ukDate(row.date)), text(""), text("Cost of sales"),
      text(billWords(row)), pounds(row.netPence, row.kind === "supplier_credit"), text("No VAT"), '"GBP"'] },
  },
};
function paymentWords(row: PaymentRow) {
  const how = methods[row.method] ?? "Other";
  const said = row.reference ? `: ${row.reference}` : "";
  return row.kind === "payment_reversal" ? `Payment reversed (${how}${said})` : `Payment recorded by you (${how}${said})`;
}
function billWords(row: BillRow) {
  return `${row.kind === "supplier_credit" ? "Supplier credit" : "Supplier bill"}${row.number ? ` ${row.number}` : ""}: ${row.job}`;
}

/** Pure. The file's text: a header and one CRLF-ended line per row, every cell quoted. */
export function accountsCsv(kind: AccountsExportKind, format: AccountsExportFormat, rows: readonly AccountsRow[]) {
  const layout = layouts[kind][format];
  const lines = [layout.header.map(name => csvCell(name)), ...rows.map(row => layout.line(row as never))];
  return lines.map(cells => `${cells.join(",")}\r\n`).join("");
}

export const accountsFileName = ({ kind, format, from, to }: AccountsExportQuery) =>
  `jobguard-${kind}-${format}-${from}-to-${to}.csv`;

// Each read joins the job, whose v2_practice_firm rule keeps every other firm's jobs (and so their money) out.
const reads: Record<AccountsExportKind, string> = {
  invoices: `
    SELECT 'invoice' AS kind, i.invoice_number AS number, to_char(i.issued_on, 'YYYY-MM-DD') AS date,
      coalesce(nullif(i.parties_snapshot->'payingParty'->>'name', ''), nullif(i.parties_snapshot->'customer'->>'name', '')) AS contact,
      j.title AS job, i.net_pence::text AS "netPence", i.tax_pence::text AS "taxPence", i.total_pence::text AS "totalPence"
    FROM app.customer_invoice i JOIN app.job j ON (j.tenant_id, j.id) = (i.tenant_id, i.job_id)
    WHERE i.issued_on BETWEEN $1::date AND $2::date
    ORDER BY i.issued_on, i.invoice_number COLLATE "C" LIMIT $3`,
  payments: `
    SELECT * FROM (
      SELECT 'payment' AS kind, to_char(p.paid_on, 'YYYY-MM-DD') AS date, p.paid_on AS sort_day, p.created_at AS sort_at, p.id,
        p.amount_pence::text AS "amountPence", p.method, p.reference, i.invoice_number AS "invoiceNumber",
        coalesce(nullif(i.parties_snapshot->'payingParty'->>'name', ''), nullif(i.parties_snapshot->'customer'->>'name', '')) AS contact
      FROM app.customer_payment p
      JOIN app.customer_invoice i ON (i.tenant_id, i.job_id, i.id) = (p.tenant_id, p.job_id, p.invoice_id)
      JOIN app.job j ON (j.tenant_id, j.id) = (p.tenant_id, p.job_id)
      WHERE p.paid_on BETWEEN $1::date AND $2::date
      UNION ALL
      SELECT 'payment_reversal', to_char((r.created_at AT TIME ZONE 'Europe/London')::date, 'YYYY-MM-DD'),
        (r.created_at AT TIME ZONE 'Europe/London')::date, r.created_at, r.id,
        p.amount_pence::text, p.method, p.reference, i.invoice_number,
        coalesce(nullif(i.parties_snapshot->'payingParty'->>'name', ''), nullif(i.parties_snapshot->'customer'->>'name', ''))
      FROM app.customer_payment_reversal r
      JOIN app.customer_payment p ON (p.tenant_id, p.job_id, p.id) = (r.tenant_id, r.job_id, r.payment_id)
      JOIN app.customer_invoice i ON (i.tenant_id, i.job_id, i.id) = (p.tenant_id, p.job_id, p.invoice_id)
      JOIN app.job j ON (j.tenant_id, j.id) = (r.tenant_id, r.job_id)
      WHERE (r.created_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date
    ) money ORDER BY sort_day, sort_at, id LIMIT $3`,
  // A bill counts once its figures are confirmed (the latest revision); an unconfirmed or held bill is left out.
  bills: `
    SELECT CASE d.document_type WHEN 'credit' THEN 'supplier_credit' ELSE 'bill' END AS kind,
      to_char((d.created_at AT TIME ZONE 'Europe/London')::date, 'YYYY-MM-DD') AS date, d.supplier_context AS supplier,
      d.document_number AS number, j.title AS job, f.net_pence::text AS "netPence"
    FROM app.supplier_document d
    JOIN app.job j ON (j.tenant_id, j.id) = (d.tenant_id, d.job_id)
    JOIN LATERAL (SELECT r.net_pence FROM app.supplier_fact_revision r
      WHERE (r.tenant_id, r.job_id, r.document_id) = (d.tenant_id, d.job_id, d.id) ORDER BY r.revision DESC LIMIT 1) f ON true
    WHERE d.status = 'ready' AND d.document_type IN ('invoice', 'credit')
      AND (d.created_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date
    ORDER BY d.created_at, d.id LIMIT $3`,
};

export class AccountsExportRepository {
  constructor(private readonly pool: Pool) {}

  /** The rows of one export, read in one transaction. Only the bound firm's own signed-in builder may read them. */
  async rows(context: VerifiedTenantContext, sessionId: string, input: unknown): Promise<AccountsRow[]> {
    const parsed = accountsExportQueryV1.safeParse(input);
    if (!parsed.success) throw new AccountsExportError("ACCOUNTS_EXPORT_INVALID");
    const { kind, from, to } = parsed.data;
    return withTenant(this.pool, context, async ({ $client: client }) => {
      const digest = createHash("sha256").update(sessionId).digest("hex");
      // The signed-in person's membership, resolved from their verified credential and bound firm.
      const { rows: [builder] } = await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [digest]);
      if (!builder?.id) throw new AccountsExportError("ACCOUNTS_EXPORT_BUILDER_REQUIRED");
      const { rows } = await client.query<AccountsRow>(reads[kind], [from, to, ACCOUNTS_EXPORT_MAX_ROWS + 1]);
      // A file cut short would read as the whole period in the accounts, so too many rows is refused, never trimmed.
      if (rows.length > ACCOUNTS_EXPORT_MAX_ROWS) throw new AccountsExportError("ACCOUNTS_EXPORT_TOO_MANY_ROWS");
      return rows.map(row => {
        const { sort_day: _day, sort_at: _at, id: _id, ...kept } = row as AccountsRow & { sort_day?: unknown; sort_at?: unknown; id?: unknown };
        return kept as AccountsRow;
      });
    });
  }

  async export(context: VerifiedTenantContext, sessionId: string, input: unknown) {
    const rows = await this.rows(context, sessionId, input);
    const query = accountsExportQueryV1.parse(input);
    return { fileName: accountsFileName(query), csv: accountsCsv(query.kind, query.format, rows), rowCount: rows.length };
  }
}
