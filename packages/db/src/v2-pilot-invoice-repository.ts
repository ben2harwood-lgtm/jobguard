import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { jobPartiesSnapshotV1, pilotInvoiceDocumentV1, pilotInvoiceMissing, pilotInvoiceMissingReason, renderPilotInvoicePdf,
  type PilotBillingAddress, type PilotInvoiceDocument } from "@jobguard/core";
import { readFirmProfile } from "./firm-profile-repository.js";
import { practiceMaterialPool } from "./practice-session.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";

/**
 * PILOT-INVOICE (V2 pilot only, 2366). The plain invoice a builder hands to their customer: frozen once, when the invoice
 * is issued, in the same transaction, and every PDF is rendered from that frozen copy. Callers decide pilot or not;
 * rehearsal and practice never call this, so main's practice document is unchanged there.
 */
export class PilotInvoiceError extends Error {
  constructor(readonly code: "PILOT_INVOICE_DETAILS_MISSING" | "PILOT_INVOICE_NOT_FOUND", readonly reason?: string) {
    super(code);
  }
}

/** A frozen copy the database refuses: issuing again would be refused the same way, so the builder isn't told to retry. */
export const PILOT_INVOICE_REFUSED = "This invoice couldn't be issued, and nothing was issued. Issuing it again won't help: tell Complete Works what you were doing so we can fix it.";
export const PILOT_CREDIT_NOTE_NO_INVOICE = "This invoice has no plain copy to correct, so a credit note can't be issued for it here. Nothing was issued.";
export const PILOT_INVOICE_UNPRINTABLE = "Some invoice details don't fit on the invoice. Check your business details and the customer's and site's addresses, then issue again. Nothing was issued.";

type Client = Pick<PoolClient, "query">;
type Parties = { payerName: string | null; payerEmail: string | null; siteAddressLines: string[]; sitePostcode: string | null };

async function parties(client: Client, tenantId: string, jobId: string): Promise<Parties> {
  const { rows: [row] } = await client.query<{ snapshot: unknown }>(`SELECT s.snapshot FROM app.job_party_snapshot s
    JOIN app.job_party_current x ON (x.tenant_id, x.binding_id) = (s.tenant_id, s.binding_id)
    WHERE (s.tenant_id, s.job_id) = ($1, $2)`, [tenantId, jobId]);
  const parsed = jobPartiesSnapshotV1.safeParse(row?.snapshot);
  if (!parsed.success) return { payerName: null, payerEmail: null, siteAddressLines: [], sitePostcode: null };
  const { payingParty, site } = parsed.data;
  return { payerName: payingParty.name, payerEmail: payingParty.email ?? null,
    siteAddressLines: [...(site.unit ? [site.unit] : []), ...site.addressLines, site.town], sitePostcode: site.postcode };
}

async function base(db: TenantTransaction, tenantId: string, jobId: string, vatNumber: string | null, billing?: PilotBillingAddress) {
  const profile = await readFirmProfile(db);
  const party = await parties(db.$client, tenantId, jobId);
  const missing = pilotInvoiceMissing({ supplierName: profile?.tradingName ?? null, supplierAddressLines: profile?.addressLines ?? [],
    registered: vatNumber !== null, vatNumber, ...party, billingAddressConfirmed: billing !== undefined });
  if (missing.length || !profile) throw new PilotInvoiceError("PILOT_INVOICE_DETAILS_MISSING", pilotInvoiceMissingReason(missing));
  return {
    supplier: { name: profile.tradingName, addressLines: profile.addressLines,
      ...(profile.contactEmail ? { email: profile.contactEmail } : {}), ...(profile.contactPhone ? { phone: profile.contactPhone } : {}) },
    vatNumber,
    billTo: { name: party.payerName!, email: party.payerEmail!,
      ...(billing ? { address: billing.kind === "site" ? { addressLines: party.siteAddressLines, postcode: party.sitePostcode! }
        : { addressLines: billing.addressLines, postcode: billing.postcode } } : {}) },
    site: { addressLines: party.siteAddressLines, postcode: party.sitePostcode! },
  };
}

async function store(client: Client, tenantId: string, jobId: string, invoiceId: string, raw: unknown): Promise<PilotInvoiceDocument> {
  // A detail the paper can't hold refuses the issue in plain words (inside the issuing transaction, so nothing is written).
  const parsed = pilotInvoiceDocumentV1.safeParse(raw);
  if (!parsed.success) throw new PilotInvoiceError("PILOT_INVOICE_DETAILS_MISSING", PILOT_INVOICE_UNPRINTABLE);
  const document = parsed.data;
  const json = JSON.stringify(document);
  // A replay of the same issue finds its frozen copy already there and keeps it.
  // A refused copy (a number the firm already used, a rule the row breaks) aborts the issuing transaction, so nothing is
  // issued; it would be refused again on every retry, so it is said plainly rather than as "couldn't tell, press again".
  // Savepoint: the refusal must not leave the transaction aborted before the error reaches the caller's rollback.
  await client.query("SAVEPOINT pilot_invoice_document");
  try {
    await client.query(`INSERT INTO app.v2_pilot_invoice_document (tenant_id, firm_key, job_id, invoice_kind, invoice_id, invoice_number,
        document, document_sha256)
      VALUES ($1, app.current_firm_profile_key(), $2, $3, $4, $5, $6::jsonb, $7) ON CONFLICT (tenant_id, invoice_id) DO NOTHING`,
    [tenantId, jobId, document.kind, invoiceId, document.number, json, createHash("sha256").update(json).digest("hex")]);
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT pilot_invoice_document");
    const code = (error as { code?: string }).code;
    if (code === "23505" || code === "23514" || code === "42501") throw new PilotInvoiceError("PILOT_INVOICE_DETAILS_MISSING", PILOT_INVOICE_REFUSED);
    throw error;
  }
  await client.query("RELEASE SAVEPOINT pilot_invoice_document");
  return document;
}

/** Codex BA18: a replayed issue keeps the copy it already froze, before anything is rebuilt from today's details (a firm
 *  address or payer email removed since must not make a replay look as if nothing was issued). */
async function kept(client: Client, tenantId: string, jobId: string, invoiceId: string): Promise<PilotInvoiceDocument | null> {
  const { rows: [row] } = await client.query<{ document: unknown }>(`SELECT document FROM app.v2_pilot_invoice_document
    WHERE (tenant_id, job_id, invoice_id) = ($1, $2, $3)`, [tenantId, jobId, invoiceId]);
  if (!row) return null;
  const parsed = pilotInvoiceDocumentV1.safeParse(row.document);
  return parsed.success ? parsed.data : null;
}

/** A deposit or stage invoice, inside the transaction that issued it. */
export async function freezePilotStageInvoice(db: TenantTransaction, tenantId: string, jobId: string, stageInvoiceId: string,
  billing?: PilotBillingAddress) {
  const frozen = await kept(db.$client, tenantId, jobId, stageInvoiceId);
  if (frozen) return frozen;
  const { rows: [stage] } = await db.$client.query<{ number: string; issued_on: string; vat_number: string | null; net: string; tax: string;
    total: string; stage_index: number; label: string | null; trigger: string | null }>(`
    SELECT s.invoice_number AS number, to_char(s.issued_on, 'YYYY-MM-DD') AS issued_on, s.vat_number, s.net_pence::text AS net,
      s.tax_pence::text AS tax, s.total_pence::text AS total, s.stage_index,
      p.stages -> s.stage_index ->> 'label' AS label, p.stages -> s.stage_index -> 'trigger' ->> 'kind' AS trigger
    FROM app.v2_stage_invoice s
    LEFT JOIN app.v2_payment_schedule p ON (p.tenant_id, p.job_id, p.quote_revision_id) = (s.tenant_id, s.job_id, s.quote_revision_id)
    WHERE (s.tenant_id, s.job_id, s.id) = ($1, $2, $3)`, [tenantId, jobId, stageInvoiceId]);
  if (!stage) throw new PilotInvoiceError("PILOT_INVOICE_NOT_FOUND");
  const kind = stage.stage_index === 0 && stage.trigger === "acceptance" ? "deposit" : "stage";
  const net = Number(stage.net), tax = Number(stage.tax), total = Number(stage.total);
  const head = kind === "deposit" ? "Deposit" : `Stage payment ${stage.stage_index + 1}`;
  // The builder's own label, unless it only repeats the heading ("Deposit: Deposit").
  const label = stage.label?.trim();
  const description = label && label.toLowerCase() !== "deposit" && label.toLowerCase() !== head.toLowerCase() ? `${head}: ${label}` : head;
  return store(db.$client, tenantId, jobId, stageInvoiceId, { version: "pilot-invoice.v1", kind, number: stage.number,
    issuedOn: stage.issued_on, supplyDate: stage.issued_on, ...await base(db, tenantId, jobId, stage.vat_number, billing),
    lines: [{ description, netPence: net }], netPence: net, taxPence: tax, totalPence: total, billed: [],
    due: { netPence: net, taxPence: tax, totalPence: total } });
}

/** The final invoice, inside the transaction that issued it: its lines, its full figures and the stage invoices it takes off. */
export async function freezePilotFinalInvoice(db: TenantTransaction, tenantId: string, jobId: string, invoiceId: string,
  vatNumber: string | null, billing?: PilotBillingAddress) {
  const { $client: client } = db;
  const frozen = await kept(client, tenantId, jobId, invoiceId);
  if (frozen) return frozen;
  const { rows: [invoice] } = await client.query<{ number: string; issued_on: string; supply: string | null; net: string; tax: string;
    total: string; revision: string }>(`
    SELECT i.invoice_number AS number, to_char(i.issued_on, 'YYYY-MM-DD') AS issued_on,
      to_char((l.locked_at AT TIME ZONE 'Europe/London')::date, 'YYYY-MM-DD') AS supply,
      i.net_pence::text AS net, i.tax_pence::text AS tax, i.total_pence::text AS total, i.final_account_revision_id AS revision
    FROM app.customer_invoice i LEFT JOIN app.final_account_lock l ON (l.tenant_id, l.job_id) = (i.tenant_id, i.job_id)
    WHERE (i.tenant_id, i.job_id, i.id) = ($1, $2, $3)`, [tenantId, jobId, invoiceId]);
  if (!invoice) throw new PilotInvoiceError("PILOT_INVOICE_NOT_FOUND");
  // SUPP-INV (2368): an invoice for extra work bills only the lines it invoiced, not the whole final account.
  const { rows: [binding] } = await client.query<{ kind: string }>(`SELECT invoice_kind AS kind FROM app.final_account_invoice_binding
    WHERE (tenant_id, job_id, invoice_id) = ($1, $2, $3)`, [tenantId, jobId, invoiceId]);
  const supplementary = binding?.kind === "supplementary";
  const { rows: lines } = await client.query<{ description: string; net: string }>(supplementary
    ? `SELECT l.description, b.net_pence::text AS net FROM app.final_account_invoiced_line b
        JOIN app.final_account_line l ON (l.tenant_id, l.job_id, l.id) = (b.tenant_id, b.job_id, b.final_account_line_id)
        WHERE (b.tenant_id, b.job_id, b.invoice_id) = ($1, $2, $3) ORDER BY l.line_kind, l.ordinal, l.id`
    : `SELECT description, net_pence::text AS net
    FROM app.final_account_line WHERE (tenant_id, job_id, final_account_revision_id) = ($1, $2, $3) ORDER BY line_kind, ordinal, id`,
  [tenantId, jobId, supplementary ? invoiceId : invoice.revision]);
  // CREDIT-NOTE B: a deposit or stage invoice is taken off as it stands after its credit notes, which the paper names.
  const { rows: billed } = await client.query<{ number: string; issued_on: string; net: string; tax: string; credits: string[] | null }>(`
    SELECT d.stage_invoice_number AS number, to_char(s.issued_on, 'YYYY-MM-DD') AS issued_on, d.net_pence::text AS net,
      d.tax_pence::text AS tax, (SELECT array_agg(c.credit_number ORDER BY c.created_at, c.credit_number) FROM app.v2_stage_credit_note c
        WHERE (c.tenant_id, c.stage_invoice_id) = (s.tenant_id, s.id)) AS credits
    FROM app.v2_final_invoice_deduction d JOIN app.v2_stage_invoice s ON (s.tenant_id, s.job_id, s.id) = (d.tenant_id, d.job_id, d.stage_invoice_id)
    WHERE (d.tenant_id, d.job_id, d.final_invoice_id) = ($1, $2, $3) ORDER BY s.issued_on, s.stage_index, s.id`,
  [tenantId, jobId, invoiceId]);
  const net = Number(invoice.net), tax = Number(invoice.tax), total = Number(invoice.total);
  const rows = billed.map(row => ({ number: row.number, issuedOn: row.issued_on, netPence: Number(row.net), taxPence: Number(row.tax),
    totalPence: Number(row.net) + Number(row.tax), ...(row.credits?.length ? { creditNotes: row.credits } : {}) }));
  const less = (key: "netPence" | "taxPence" | "totalPence") => rows.reduce((sum, row) => sum + row[key], 0);
  return store(client, tenantId, jobId, invoiceId, { version: "pilot-invoice.v1", kind: supplementary ? "supplementary" : "final", number: invoice.number,
    issuedOn: invoice.issued_on, // SUPP-INV: the extra work was done after the final account was locked, so its supply date is the day it is invoiced.
    supplyDate: supplementary ? invoice.issued_on : invoice.supply ?? invoice.issued_on, ...await base(db, tenantId, jobId, vatNumber, billing),
    lines: lines.map(line => ({ description: line.description, netPence: Number(line.net) })), netPence: net, taxPence: tax,
    totalPence: total, billed: rows, due: { netPence: net - less("netPence"), taxPence: tax - less("taxPence"),
      totalPence: total - less("totalPence") } });
}

/**
 * CREDIT-NOTE A (2372): a credit note correcting a final invoice or an invoice for extra work, inside the transaction
 * that issued it. Who it is to, the business and the VAT number come from the frozen copy of the invoice it corrects,
 * so the credit note names the same parties as that invoice. Its figures are the amounts credited, as main's credit
 * routine stored them (a credit row's figures are negative; the paper shows what is taken off).
 */
export async function freezePilotCreditNote(db: TenantTransaction, tenantId: string, jobId: string, creditNoteId: string) {
  const { $client: client } = db;
  const { rows: [credit] } = await client.query<{ number: string; issued_on: string; net: string; tax: string; total: string;
    reason: string; invoice_id: string }>(`
    SELECT c.credit_number AS number, to_char((c.created_at AT TIME ZONE 'Europe/London')::date, 'YYYY-MM-DD') AS issued_on,
      (-c.net_pence)::text AS net, (-c.tax_pence)::text AS tax, (-c.total_pence)::text AS total, c.reason, c.invoice_id
    FROM app.customer_credit_note c WHERE (c.tenant_id, c.job_id, c.id) = ($1, $2, $3)`, [tenantId, jobId, creditNoteId]);
  if (!credit) throw new PilotInvoiceError("PILOT_INVOICE_NOT_FOUND");
  const { rows: [original] } = await client.query<{ document: unknown }>(`SELECT document FROM app.v2_pilot_invoice_document
    WHERE (tenant_id, job_id, invoice_id) = ($1, $2, $3)`, [tenantId, jobId, credit.invoice_id]);
  // An invoice issued in the pilot always has its frozen copy; one without (issued before the pilot) can't be credited here.
  const invoice = pilotInvoiceDocumentV1.safeParse(original?.document);
  if (!invoice.success || (invoice.data.kind !== "final" && invoice.data.kind !== "supplementary")) {
    throw new PilotInvoiceError("PILOT_INVOICE_DETAILS_MISSING", PILOT_CREDIT_NOTE_NO_INVOICE);
  }
  const { supplier, vatNumber, billTo, site } = invoice.data;
  const net = Number(credit.net), tax = Number(credit.tax), total = Number(credit.total);
  return store(client, tenantId, jobId, creditNoteId, { version: "pilot-invoice.v1", kind: "credit", number: credit.number,
    issuedOn: credit.issued_on, supplyDate: invoice.data.supplyDate, supplier, vatNumber, billTo, site,
    lines: [{ description: `Credit against invoice ${invoice.data.number}`, netPence: net }], netPence: net, taxPence: tax,
    totalPence: total, billed: [], due: { netPence: net, taxPence: tax, totalPence: total },
    corrects: { number: invoice.data.number, issuedOn: invoice.data.issuedOn, reason: credit.reason } });
}

/**
 * CREDIT-NOTE B (2373): a credit note correcting a deposit or stage invoice, inside the transaction that issued it. The
 * parties, business and VAT number come from that invoice's frozen copy, as CREDIT-NOTE A's do; the figures are the
 * amounts credited, as the credit row stores them (positive: what is taken off).
 */
export async function freezePilotStageCreditNote(db: TenantTransaction, tenantId: string, jobId: string, creditNoteId: string) {
  const { $client: client } = db;
  const { rows: [credit] } = await client.query<{ number: string; issued_on: string; net: string; tax: string; total: string;
    reason: string; stage_invoice_id: string }>(`
    SELECT c.credit_number AS number, to_char(c.issued_on, 'YYYY-MM-DD') AS issued_on, c.net_pence::text AS net,
      c.tax_pence::text AS tax, c.total_pence::text AS total, c.reason, c.stage_invoice_id
    FROM app.v2_stage_credit_note c WHERE (c.tenant_id, c.job_id, c.id) = ($1, $2, $3)`, [tenantId, jobId, creditNoteId]);
  if (!credit) throw new PilotInvoiceError("PILOT_INVOICE_NOT_FOUND");
  const { rows: [original] } = await client.query<{ document: unknown }>(`SELECT document FROM app.v2_pilot_invoice_document
    WHERE (tenant_id, job_id, invoice_id) = ($1, $2, $3)`, [tenantId, jobId, credit.stage_invoice_id]);
  const invoice = pilotInvoiceDocumentV1.safeParse(original?.document);
  if (!invoice.success || (invoice.data.kind !== "deposit" && invoice.data.kind !== "stage")) {
    throw new PilotInvoiceError("PILOT_INVOICE_DETAILS_MISSING", PILOT_CREDIT_NOTE_NO_INVOICE);
  }
  const { supplier, vatNumber, billTo, site } = invoice.data;
  const net = Number(credit.net), tax = Number(credit.tax), total = Number(credit.total);
  return store(client, tenantId, jobId, creditNoteId, { version: "pilot-invoice.v1", kind: "credit", number: credit.number,
    issuedOn: credit.issued_on, supplyDate: invoice.data.supplyDate, supplier, vatNumber, billTo, site,
    lines: [{ description: `Credit against ${invoice.data.kind === "deposit" ? "deposit " : ""}invoice ${invoice.data.number}`, netPence: net }],
    netPence: net, taxPence: tax, totalPence: total, billed: [], due: { netPence: net, taxPence: tax, totalPence: total },
    corrects: { number: invoice.data.number, issuedOn: invoice.data.issuedOn, reason: credit.reason } });
}

export class PilotInvoiceRepository {
  constructor(private readonly pool: Pool, private readonly sessionId?: string) {}

  // Same firm-bound read as GuardedPracticeInvoiceRepository: the session's practice material pool when there is a session.
  private scopedPool(): Pool {
    return this.sessionId ? practiceMaterialPool(this.pool, createHash("sha256").update(this.sessionId).digest("hex")) : this.pool;
  }

  /** The frozen document of one of the job's invoices (final, stage or deposit), or PILOT_INVOICE_NOT_FOUND. */
  document(context: VerifiedTenantContext, jobId: string, invoiceId: string): Promise<PilotInvoiceDocument> {
    return withTenant(this.scopedPool(), context, async ({ $client: client }) => {
      const { rows: [row] } = await client.query<{ document: unknown }>(`SELECT document FROM app.v2_pilot_invoice_document
        WHERE (tenant_id, job_id, invoice_id) = ($1, $2, $3)`, [context.tenantId, jobId, invoiceId]);
      if (!row) throw new PilotInvoiceError("PILOT_INVOICE_NOT_FOUND");
      return pilotInvoiceDocumentV1.parse(row.document);
    });
  }

  /** Every frozen invoice of the job, for screens that show who each invoice is to (the stored copy, never the placeholder). */
  listForJob(context: VerifiedTenantContext, jobId: string): Promise<{ invoiceId: string; document: PilotInvoiceDocument }[]> {
    return withTenant(this.scopedPool(), context, async ({ $client: client }) => {
      const { rows } = await client.query<{ invoice_id: string; document: unknown }>(`SELECT invoice_id, document
        FROM app.v2_pilot_invoice_document WHERE (tenant_id, job_id) = ($1, $2) ORDER BY recorded_at, invoice_number`, [context.tenantId, jobId]);
      // Outside review: one unreadable copy never hides the job's other invoices; it is listed as having no copy.
      return rows.flatMap(row => { const parsed = pilotInvoiceDocumentV1.safeParse(row.document);
        return parsed.success ? [{ invoiceId: row.invoice_id, document: parsed.data }] : []; });
    });
  }

  async pdf(context: VerifiedTenantContext, jobId: string, invoiceId: string): Promise<Uint8Array> {
    return renderPilotInvoicePdf(await this.document(context, jobId, invoiceId));
  }
}
