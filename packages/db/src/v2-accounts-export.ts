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

/**
 * V2-DF-11. One CSV of the signed-in firm's issued invoices and credit notes, recorded payments or confirmed supplier bills
 * for a date range, laid out for Xero's or QuickBooks' own import. Read only: nothing is sent to either, and nothing is written.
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

/**
 * The most rows one file may hold, so the tool takes it whole: Xero's import takes 500 lines, QuickBooks' 100 invoices or
 * bills. A bank-statement file of payments takes far more. Over the limit is refused, never trimmed.
 */
export const accountsExportLimit = (kind: AccountsExportKind, format: AccountsExportFormat) =>
  kind === "payments" ? 5000 : format === "xero" ? 500 : 100;

export class AccountsExportError extends Error {
  constructor(readonly code: "ACCOUNTS_EXPORT_INVALID" | "ACCOUNTS_EXPORT_TOO_MANY_ROWS" | "ACCOUNTS_EXPORT_BUILDER_REQUIRED" |
    "ACCOUNTS_EXPORT_CREDIT_NOT_SPLIT" | "ACCOUNTS_EXPORT_TOO_MANY_CREDITS", readonly limit?: number) {
    super(code);
  }
}

export type InvoiceRow = { kind: "invoice" | "credit_note"; number: string; date: string; contact: string | null; job: string;
  /** Signed: a credit note's figures are negative, as stored. */
  netPence: string; taxPence: string; invoiceNumber: string };
export type PaymentRow = { kind: "payment" | "payment_reversal"; date: string; amountPence: string; contact: string | null;
  invoiceNumber: string; method: string; reference: string };
export type BillRow = { kind: "bill" | "supplier_credit"; date: string; supplier: string; number: string | null; job: string;
  netPence: string };
export type AccountsRow = InvoiceRow | PaymentRow | BillRow;
/** A record the file can't carry, named on the screen so it is entered by hand rather than lost. A credit note carries its
 * stored VAT and total (H1 EX-01); a supplier credit is net only, as every supplier bill in these files is. */
export type LeftOut = { kind: "credit_note" | "supplier_credit"; number: string | null; date: string; netPence: string;
  taxPence: string | null; totalPence: string | null };
/** H1 EX-01: the most credits a QuickBooks file may leave out. The list travels in one response header, and a builder types
 * each one by hand, so more is refused (choose a shorter range, or Xero), never cut short. */
export const ACCOUNTS_EXPORT_LEFT_OUT_LIMIT = 20;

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
const vatOnIncome = (row: InvoiceRow, format: AccountsExportFormat) => BigInt(row.taxPence) !== 0n
  ? (format === "xero" ? "20% (VAT on Income)" : "20.0% S") : "No VAT";
const fallbackContact = "Customer";
// No due date is stored, so each document is due on its own date; the builder changes it to their terms in the tool.
const invoiceWords = (row: InvoiceRow) => row.kind === "credit_note"
  ? `Credit note ${row.number} against invoice ${row.invoiceNumber}: ${row.job}` : `Invoice ${row.number}: ${row.job}`;

type Layout = { header: string[]; line: (row: never) => string[] };
const layouts: Record<AccountsExportKind, Record<AccountsExportFormat, Layout>> = {
  invoices: {
    // Xero's sales invoice import: a negative amount imports as a credit note. 200 is Xero's standard Sales account.
    xero: { header: ["*ContactName", "*InvoiceNumber", "Reference", "*InvoiceDate", "*DueDate", "*Description", "*Quantity",
      "*UnitAmount", "*AccountCode", "*TaxType", "TaxAmount", "Currency"],
    line: (row: InvoiceRow) => [text(row.contact ?? fallbackContact), text(row.number), text(row.job), text(ukDate(row.date)),
      text(ukDate(row.date)), text(invoiceWords(row)), '"1"', pounds(row.netPence), '"200"', text(vatOnIncome(row, "xero")),
      pounds(row.taxPence), '"GBP"'] },
    quickbooks: { header: ["InvoiceNo", "Customer", "InvoiceDate", "DueDate", "ItemDescription", "ItemQuantity", "ItemRate",
      "ItemAmount", "ItemTaxCode", "ItemTaxAmount", "Currency"],
    line: (row: InvoiceRow) => [text(row.number), text(row.contact ?? fallbackContact), text(ukDate(row.date)), text(ukDate(row.date)),
      text(invoiceWords(row)), '"1"', pounds(row.netPence), pounds(row.netPence),
      text(vatOnIncome(row, "quickbooks")), pounds(row.taxPence), '"GBP"'] },
  },
  payments: {
    // A bank-statement style file each tool can match against its invoices. A reversal is the payment taken back out.
    xero: { header: ["*Date", "*Amount", "Payee", "Description", "Reference"],
      line: (row: PaymentRow) => [text(ukDate(row.date)), pounds(row.amountPence, row.kind === "payment_reversal"),
        text(row.contact ?? fallbackContact), text(paymentWords(row)), text(row.invoiceNumber)] },
    quickbooks: { header: ["Date", "Description", "Amount"],
      line: (row: PaymentRow) => [text(ukDate(row.date)), text(`${paymentWords(row)} - ${row.invoiceNumber}`),
        pounds(row.amountPence, row.kind === "payment_reversal")] },
  },
  bills: {
    // Net only: JobGuard keeps the confirmed net of a supplier bill, not its VAT. 310 is Xero's standard Cost of Goods Sold.
    xero: { header: ["*ContactName", "*InvoiceNumber", "*InvoiceDate", "*DueDate", "*Description", "*Quantity", "*UnitAmount",
      "*AccountCode", "*TaxType", "Currency"],
    line: (row: BillRow) => [text(row.supplier), text(row.number ?? ""), text(ukDate(row.date)), text(ukDate(row.date)),
      text(billWords(row)), '"1"', pounds(row.netPence, row.kind === "supplier_credit"), '"310"', text("No VAT"), '"GBP"'] },
    quickbooks: { header: ["BillNo", "Supplier", "BillDate", "DueDate", "Account", "LineDescription", "LineAmount", "LineTaxCode",
      "Currency"],
    line: (row: BillRow) => [text(row.number ?? ""), text(row.supplier), text(ukDate(row.date)), text(ukDate(row.date)),
      text("Cost of sales"), text(billWords(row)), pounds(row.netPence), text("No VAT"), '"GBP"'] },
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

/**
 * Pure. QuickBooks' file imports take no credit notes (a negative invoice or bill is refused), so a QuickBooks file carries
 * the invoices and bills only and names each credit it left out, for the builder to enter by hand. Xero takes them all.
 */
export function splitForFormat(format: AccountsExportFormat, rows: readonly AccountsRow[]) {
  if (format === "xero") return { rows: [...rows], leftOut: [] as LeftOut[] };
  const kept: AccountsRow[] = [], leftOut: LeftOut[] = [];
  for (const row of rows) {
    if (row.kind === "credit_note") leftOut.push({ kind: row.kind, number: row.number, date: row.date, netPence: row.netPence,
      taxPence: row.taxPence, totalPence: String(BigInt(row.netPence) + BigInt(row.taxPence)) });
    else if (row.kind === "supplier_credit") leftOut.push({ kind: row.kind, number: row.number, date: row.date, netPence: `-${row.netPence}`,
      taxPence: null, totalPence: null });
    else kept.push(row);
  }
  return { rows: kept, leftOut };
}

export const accountsFileName = ({ kind, format, from, to }: AccountsExportQuery) =>
  `jobguard-${kind}-${format}-${from}-to-${to}.csv`;

const payer = (alias: string) => `coalesce(nullif(${alias}.parties_snapshot->'payingParty'->>'name', ''),
  nullif(${alias}.parties_snapshot->'customer'->>'name', ''))`;
// PILOT-INVOICE: a deposit or stage invoice names the customer on its copy frozen at issue (2366, pilot only). Without one
// (rehearsal) the row keeps the plain "Customer" it had before.
const stagePayer = (alias: string) => `(SELECT nullif(d.document->'billTo'->>'name', '') FROM app.v2_pilot_invoice_document d
  WHERE (d.tenant_id, d.job_id, d.invoice_id) = (${alias}.tenant_id, ${alias}.job_id, ${alias}.id))`;
// Each read joins the job, whose v2_practice_firm rule keeps every other firm's jobs (and so their money) out.
const reads: Record<AccountsExportKind, string> = {
  // A credit note is its own row on the day it was issued (London), with the negative net and VAT it stores.
  invoices: `
    SELECT * FROM (
      SELECT 'invoice' AS kind, i.invoice_number AS number, to_char(i.issued_on, 'YYYY-MM-DD') AS date, i.issued_on AS sort_day,
        ${payer("i")} AS contact, j.title AS job,
        -- Q149: a final invoice charges its full value less the stage invoices already issued, so its net and VAT
        -- here are what is due on it; each stage invoice is its own row below. No VAT is counted twice.
        (i.net_pence - coalesce(d.net, 0))::text AS "netPence", (i.tax_pence - coalesce(d.tax, 0))::text AS "taxPence",
        i.invoice_number AS "invoiceNumber"
      FROM app.customer_invoice i JOIN app.job j ON (j.tenant_id, j.id) = (i.tenant_id, i.job_id)
      LEFT JOIN LATERAL (SELECT sum(x.net_pence) AS net, sum(x.tax_pence) AS tax FROM app.v2_final_invoice_deduction x
        WHERE (x.tenant_id, x.final_invoice_id) = (i.tenant_id, i.id)) d ON true
      WHERE i.issued_on BETWEEN $1::date AND $2::date
      UNION ALL
      SELECT 'invoice', s.invoice_number, to_char(s.issued_on, 'YYYY-MM-DD'), s.issued_on, ${stagePayer("s")}, j.title,
        s.net_pence::text, s.tax_pence::text, s.invoice_number
      FROM app.v2_stage_invoice s JOIN app.job j ON (j.tenant_id, j.id) = (s.tenant_id, s.job_id)
      WHERE s.issued_on BETWEEN $1::date AND $2::date
      UNION ALL
      SELECT 'credit_note', c.credit_number, to_char((c.created_at AT TIME ZONE 'Europe/London')::date, 'YYYY-MM-DD'),
        (c.created_at AT TIME ZONE 'Europe/London')::date, ${payer("i")}, j.title, c.net_pence::text, c.tax_pence::text,
        i.invoice_number
      FROM app.customer_credit_note c
      JOIN app.customer_invoice i ON (i.tenant_id, i.job_id, i.id) = (c.tenant_id, c.job_id, c.invoice_id)
      JOIN app.job j ON (j.tenant_id, j.id) = (c.tenant_id, c.job_id)
      WHERE (c.created_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date
      UNION ALL
      -- CREDIT-NOTE B (2373): a credit note against a deposit or stage invoice, its own row on the day it was issued,
      -- negative like every credit note here. The customer is the one on its frozen copy, else the invoice's.
      SELECT 'credit_note', c.credit_number, to_char(c.issued_on, 'YYYY-MM-DD'), c.issued_on,
        coalesce(${stagePayer("c")}, ${stagePayer("s")}), j.title, (-c.net_pence)::text, (-c.tax_pence)::text, s.invoice_number
      FROM app.v2_stage_credit_note c
      JOIN app.v2_stage_invoice s ON (s.tenant_id, s.job_id, s.id) = (c.tenant_id, c.job_id, c.stage_invoice_id)
      JOIN app.job j ON (j.tenant_id, j.id) = (c.tenant_id, c.job_id)
      WHERE c.issued_on BETWEEN $1::date AND $2::date
    ) sales ORDER BY sort_day, number COLLATE "C" LIMIT $3`,
  payments: `
    SELECT * FROM (
      SELECT 'payment' AS kind, to_char(p.paid_on, 'YYYY-MM-DD') AS date, p.paid_on AS sort_day, p.created_at AS sort_at, p.id,
        p.amount_pence::text AS "amountPence", p.method, p.reference, i.invoice_number AS "invoiceNumber", ${payer("i")} AS contact
      FROM app.customer_payment p
      JOIN app.customer_invoice i ON (i.tenant_id, i.job_id, i.id) = (p.tenant_id, p.job_id, p.invoice_id)
      JOIN app.job j ON (j.tenant_id, j.id) = (p.tenant_id, p.job_id)
      WHERE p.paid_on BETWEEN $1::date AND $2::date
      UNION ALL
      SELECT 'payment_reversal', to_char((r.created_at AT TIME ZONE 'Europe/London')::date, 'YYYY-MM-DD'),
        (r.created_at AT TIME ZONE 'Europe/London')::date, r.created_at, r.id,
        p.amount_pence::text, p.method, p.reference, i.invoice_number, ${payer("i")}
      FROM app.customer_payment_reversal r
      JOIN app.customer_payment p ON (p.tenant_id, p.job_id, p.id) = (r.tenant_id, r.job_id, r.payment_id)
      JOIN app.customer_invoice i ON (i.tenant_id, i.job_id, i.id) = (p.tenant_id, p.job_id, p.invoice_id)
      JOIN app.job j ON (j.tenant_id, j.id) = (r.tenant_id, r.job_id)
      WHERE (r.created_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date
      UNION ALL
      -- Q149: receipts and reversals against stage and deposit invoices.
      SELECT 'payment', to_char(p.paid_on, 'YYYY-MM-DD'), p.paid_on, p.created_at, p.id, p.amount_pence::text, p.method,
        p.reference, s.invoice_number, ${stagePayer("s")}
      FROM app.v2_stage_invoice_payment p
      JOIN app.v2_stage_invoice s ON (s.tenant_id, s.job_id, s.id) = (p.tenant_id, p.job_id, p.stage_invoice_id)
      JOIN app.job j ON (j.tenant_id, j.id) = (p.tenant_id, p.job_id)
      WHERE p.paid_on BETWEEN $1::date AND $2::date
      UNION ALL
      SELECT 'payment_reversal', to_char((r.created_at AT TIME ZONE 'Europe/London')::date, 'YYYY-MM-DD'),
        (r.created_at AT TIME ZONE 'Europe/London')::date, r.created_at, r.payment_id, p.amount_pence::text, p.method,
        p.reference, s.invoice_number, ${stagePayer("s")}
      FROM app.v2_stage_invoice_payment_reversal r
      JOIN app.v2_stage_invoice_payment p ON (p.tenant_id, p.id) = (r.tenant_id, r.payment_id)
      JOIN app.v2_stage_invoice s ON (s.tenant_id, s.job_id, s.id) = (p.tenant_id, p.job_id, p.stage_invoice_id)
      JOIN app.job j ON (j.tenant_id, j.id) = (p.tenant_id, p.job_id)
      WHERE (r.created_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date
    ) money ORDER BY sort_day, sort_at, id LIMIT $3`,
  // A bill counts once its figures are confirmed, at its latest revision, whose confirmed type says bill or credit. An
  // unconfirmed or held bill is left out, and so is a bill another bill replaced (K10's job profit rule), so no cost counts twice.
  bills: `
    SELECT CASE f.document_type WHEN 'credit' THEN 'supplier_credit' ELSE 'bill' END AS kind,
      to_char((d.created_at AT TIME ZONE 'Europe/London')::date, 'YYYY-MM-DD') AS date, d.supplier_context AS supplier,
      d.document_number AS number, j.title AS job, f.net_pence::text AS "netPence"
    FROM app.supplier_document d
    JOIN app.job j ON (j.tenant_id, j.id) = (d.tenant_id, d.job_id)
    JOIN LATERAL (SELECT r.document_type, r.net_pence FROM app.supplier_fact_revision r
      WHERE (r.tenant_id, r.job_id, r.document_id) = (d.tenant_id, d.job_id, d.id) ORDER BY r.revision DESC LIMIT 1) f ON true
    WHERE d.status = 'ready' AND d.document_type IN ('invoice', 'credit')
      AND (d.created_at AT TIME ZONE 'Europe/London')::date BETWEEN $1::date AND $2::date
      AND NOT EXISTS (SELECT 1 FROM app.supplier_bill_supersession s
        JOIN app.supplier_fact_revision original ON
          (original.tenant_id, original.job_id, original.id) = (s.tenant_id, s.job_id, s.original_fact_revision_id)
        JOIN app.supplier_fact_revision replacement ON
          (replacement.tenant_id, replacement.job_id, replacement.id) = (s.tenant_id, s.job_id, s.replacement_fact_revision_id)
        WHERE replacement.document_id <> original.document_id AND (s.tenant_id, s.job_id, original.document_id) = (d.tenant_id, d.job_id, d.id))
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
      // One past the largest limit is enough to know a file would be over any format's limit.
      const { rows } = await client.query<AccountsRow>(reads[kind], [from, to, accountsExportLimit("payments", "xero") + 1]);
      return rows.map(row => {
        const { sort_day: _day, sort_at: _at, id: _id, ...kept } = row as AccountsRow & { sort_day?: unknown; sort_at?: unknown; id?: unknown };
        // A credit note from before 0028 holds no net and VAT split, which would have to be guessed; it is refused instead.
        if (kept.kind === "credit_note" && (kept.netPence === null || kept.taxPence === null)) {
          throw new AccountsExportError("ACCOUNTS_EXPORT_CREDIT_NOT_SPLIT");
        }
        return kept as AccountsRow;
      });
    });
  }

  async export(context: VerifiedTenantContext, sessionId: string, input: unknown) {
    const all = await this.rows(context, sessionId, input);
    const query = accountsExportQueryV1.parse(input);
    // A file cut short would read as the whole period in the accounts, so too many rows is refused, never trimmed.
    const limit = accountsExportLimit(query.kind, query.format);
    // H1 EX-01: the read stops one past the largest limit, so check that before QuickBooks' credits are taken out;
    // otherwise a period full of credits could hide the invoices or bills after the read stopped.
    if (all.length > accountsExportLimit("payments", "xero")) throw new AccountsExportError("ACCOUNTS_EXPORT_TOO_MANY_ROWS", limit);
    const { rows, leftOut } = splitForFormat(query.format, all);
    if (rows.length > limit) throw new AccountsExportError("ACCOUNTS_EXPORT_TOO_MANY_ROWS", limit);
    if (leftOut.length > ACCOUNTS_EXPORT_LEFT_OUT_LIMIT) {
      throw new AccountsExportError("ACCOUNTS_EXPORT_TOO_MANY_CREDITS", ACCOUNTS_EXPORT_LEFT_OUT_LIMIT);
    }
    return { fileName: accountsFileName(query), csv: accountsCsv(query.kind, query.format, rows), rowCount: rows.length, leftOut };
  }
}
