import { createHash, randomUUID } from "node:crypto";
import { V2_STANDARD_TAX_POLICY, V2_VAT_REFUSALS, pilotBillingAddressV1, v2FeatureMode, v2VatChecklistV1 } from "@jobguard/core";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { PracticeAccessError } from "./practice-session.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { VatGateError, VatGateRepository } from "./v2-vat-gate-repository.js";
import { freezePilotStageCreditNote, freezePilotStageInvoice } from "./v2-pilot-invoice-repository.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u)
  .refine(value => { const date = new Date(`${value}T00:00:00Z`); return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value); });

/** Q149: issue one exact K5B-1 draft as a VAT invoice (Q133's gate, Q150's number). */
export const stageInvoiceIssueV1 = z.strictObject({
  version: z.literal("v2-stage-invoice.issue.v1"),
  commandId: uuid,
  quoteRevisionId: uuid,
  stageIndex: z.number().int().min(0).max(19),
  draftNo: z.number().int().min(1).max(1000),
  issuedOn: isoDate,
  checklist: v2VatChecklistV1,
  /** PILOT-INVOICE, pilot only: the billing address the builder confirmed (the site's, or another). Ignored elsewhere. */
  billingAddress: pilotBillingAddressV1.optional(),
});
/** Main's receipt rules (0749 record_practice_customer_receipt): attested, manual, 1p to £10bn, one of five methods. */
export const stageReceiptRecordV1 = z.strictObject({
  version: z.literal("v2-stage-receipt.record.v1"),
  commandId: uuid,
  stageInvoiceId: uuid,
  paidOn: isoDate,
  amountPence: z.number().int().min(1).max(1_000_000_000_000),
  method: z.enum(["bank_transfer", "cash", "card_elsewhere", "cheque", "other"]),
  reference: z.string().transform(value => value.trim()).pipe(z.string().min(1).max(120)),
});
export const stageReceiptReverseV1 = z.strictObject({
  version: z.literal("v2-stage-receipt.reverse.v1"),
  commandId: uuid,
  paymentId: uuid,
  reason: z.string().transform(value => value.trim()).pipe(z.string().min(3).max(240)),
});

/**
 * CREDIT-NOTE B (2373): what a credit of netPence would take off one issued deposit or stage invoice. Nothing is issued.
 */
export const stageCreditPreviewV1 = z.strictObject({
  version: z.literal("v2-stage-invoice.credit-preview.v1"),
  stageInvoiceId: uuid,
  netPence: z.number().int().min(1).max(1_000_000_000_000),
});
/** CREDIT-NOTE B (2373): issue a credit note against one issued deposit or stage invoice, at the VAT the builder saw. */
export const stageCreditIssueV1 = z.strictObject({
  version: z.literal("v2-stage-invoice.credit.v1"),
  commandId: uuid,
  stageInvoiceId: uuid,
  netPence: z.number().int().min(1).max(1_000_000_000_000),
  /** The VAT the preview showed: if the rule now gives another figure (another credit came first), nothing is issued. */
  taxPence: z.number().int().min(0).max(1_000_000_000_000),
  reason: z.string().transform(value => value.trim()).pipe(z.string().min(3).max(240)),
});

export type StageInvoiceErrorCode = "STAGE_INVOICE_INVALID" | "STAGE_INVOICE_COMMAND_CONFLICT" | "STAGE_DRAFT_NOT_LIVE" |
  "STAGE_INVOICE_AFTER_FINAL" | "STAGE_DRAFT_ALREADY_ISSUED" | "INVOICE_NUMBER_RUN_REQUIRED" | "RECEIPT_TOTAL_LIMIT" |
  "PILOT_INVOICE_NOT_YET" | "STAGE_PAYMENT_ALREADY_REVERSED" | "INVOICE_NUMBER_RUN_EXHAUSTED" | "STAGE_CREDIT_AFTER_FINAL" |
  "CREDIT_EXCEEDS_AVAILABLE_AMOUNT" | "STAGE_CREDIT_VAT_CHANGED" | "STAGE_CREDIT_LIMIT" | "STAGE_CREDIT_NO_COPY";
export class StageInvoiceError extends Error {
  constructor(readonly code: StageInvoiceErrorCode) { super(code); }
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Main's standard rate on a stage net: net / 5, half up (candidate_m1_standard_v1). */
export const stageVat = (net: bigint) => (net * 2n + 5n) / 10n;
/** Q152: a builder who isn't VAT-registered (no VAT number on the issue) charges net only. */
const stageTax = (net: bigint, vatNumber: string | null) => vatNumber === null ? 0n : stageVat(net);
/**
 * CREDIT-NOTE B (2373's rule, which the insert checks again): the VAT a credit of `net` takes off a stage invoice that
 * already has `doneNet`/`doneTax` credited. Main's credit rule: half up on the cumulative credited net, and exactly the
 * VAT left for the credit that reaches the full net. No VAT number on the invoice, no VAT. Null: more than is left.
 */
export function stageCreditTax(stage: { netPence: bigint; taxPence: bigint; vatNumber: string | null }, doneNet: bigint,
  doneTax: bigint, net: bigint): bigint | null {
  const cumulative = doneNet + net;
  if (net <= 0n || cumulative > stage.netPence) return null;
  if (stage.vatNumber === null) return 0n;
  if (cumulative === stage.netPence) return stage.taxPence - doneTax;
  const half = stageVat(cumulative);
  return (half < stage.taxPence ? half : stage.taxPence) - doneTax;
}

/** The most credit notes one stage invoice can carry, so the final invoice's copy can name them all (2373's rule). */
export const STAGE_CREDIT_NOTES_MAX = 20;
/** A further credit note is allowed below the limit; the last one allowed must take all that is left. */
export function stageCreditCountAllowed(existing: number, takesAllLeft: boolean): boolean {
  return existing < STAGE_CREDIT_NOTES_MAX - 1 || (existing === STAGE_CREDIT_NOTES_MAX - 1 && takesAllLeft);
}

type StageRow = { id: string; jobId: string; quoteRevisionId: string; stageIndex: number; draftNo: number; commandId: string;
  requestDigest: string; invoiceNumber: string; issuedOn: string; vatNumber: string | null; netPence: string; taxPence: string;
  totalPence: string; paidPence: string; creditedNetPence: string; creditedTaxPence: string; creditCount: number; paper: boolean };
const stageColumns = `s.id, s.job_id AS "jobId", s.quote_revision_id AS "quoteRevisionId", s.stage_index AS "stageIndex",
  s.draft_no AS "draftNo", s.command_id AS "commandId", s.request_digest AS "requestDigest", s.invoice_number AS "invoiceNumber",
  to_char(s.issued_on, 'YYYY-MM-DD') AS "issuedOn", s.vat_number AS "vatNumber", s.net_pence::text AS "netPence",
  s.tax_pence::text AS "taxPence", s.total_pence::text AS "totalPence",
  coalesce((SELECT sum(p.amount_pence) FROM app.v2_stage_invoice_payment p WHERE (p.tenant_id, p.stage_invoice_id) = (s.tenant_id, s.id)
    AND NOT EXISTS (SELECT FROM app.v2_stage_invoice_payment_reversal r WHERE (r.tenant_id, r.payment_id) = (p.tenant_id, p.id))), 0)::text AS "paidPence",
  coalesce((SELECT sum(c.net_pence) FROM app.v2_stage_credit_note c WHERE (c.tenant_id, c.stage_invoice_id) = (s.tenant_id, s.id)), 0)::text
    AS "creditedNetPence",
  coalesce((SELECT sum(c.tax_pence) FROM app.v2_stage_credit_note c WHERE (c.tenant_id, c.stage_invoice_id) = (s.tenant_id, s.id)), 0)::text
    AS "creditedTaxPence",
  (SELECT count(*) FROM app.v2_stage_credit_note c WHERE (c.tenant_id, c.stage_invoice_id) = (s.tenant_id, s.id))::int AS "creditCount",
  EXISTS (SELECT FROM app.v2_pilot_invoice_document d WHERE (d.tenant_id, d.invoice_id) = (s.tenant_id, s.id)) AS paper`;
type CreditRow = { id: string; stageInvoiceId: string; number: string; issuedOn: string; reason: string; netPence: string;
  taxPence: string; totalPence: string; commandId: string; requestDigest: string; paper: boolean };
const creditColumns = `c.id, c.stage_invoice_id AS "stageInvoiceId", c.credit_number AS number,
  to_char(c.issued_on, 'YYYY-MM-DD') AS "issuedOn", c.reason, c.net_pence::text AS "netPence", c.tax_pence::text AS "taxPence",
  c.total_pence::text AS "totalPence", c.command_id AS "commandId", c.request_digest AS "requestDigest",
  EXISTS (SELECT FROM app.v2_pilot_invoice_document d WHERE (d.tenant_id, d.invoice_id) = (c.tenant_id, c.id)) AS paper`;
const publicCredit = ({ stageInvoiceId: _s, commandId: _c, requestDigest: _d, ...credit }: CreditRow) => credit;

function publicStage(row: StageRow) {
  // CREDIT-NOTE B: what the invoice charges now is its total less its credit notes. Paid beyond that is the customer's
  // credit (creditPence), as before; creditedPence is what credit notes took off.
  const credited = BigInt(row.creditedNetPence) + BigInt(row.creditedTaxPence);
  const charged = BigInt(row.totalPence) - credited, paid = BigInt(row.paidPence);
  return { id: row.id, number: row.invoiceNumber, issuedOn: row.issuedOn, quoteRevisionId: row.quoteRevisionId,
    stageIndex: row.stageIndex, draftNo: row.draftNo, vatNumber: row.vatNumber, netPence: row.netPence, taxPence: row.taxPence,
    totalPence: row.totalPence, paidPence: row.paidPence, creditedNetPence: row.creditedNetPence,
    creditedTaxPence: row.creditedTaxPence, creditedPence: String(credited),
    balancePence: String(charged > paid ? charged - paid : 0n), creditPence: String(paid > charged ? paid - charged : 0n),
    // Codex BC1/BA3 P2: in the pilot a credit note copies its parties from the invoice's kept copy, so an invoice issued
    // before copies were kept can't be credited here; outside the pilot nothing is copied.
    creditable: v2FeatureMode(process.env) !== "pilot" || row.paper };
}

/**
 * Q149 / V2-K5B-2 (jobguard_v2_local only). Stage and deposit invoices issued from K5B-1 drafts, their receipts and
 * reversals, their credit notes (CREDIT-NOTE B), and the final invoice's deductions. Builder-only: every write needs the firm's owner credential.
 */
export class StageInvoiceRepository {
  private readonly vat: VatGateRepository;
  constructor(private readonly pool: Pool) { this.vat = new VatGateRepository(pool); }

  async read(context: VerifiedTenantContext, jobId: string, sessionId: string) {
    return withTenant(this.pool, context, async ({ $client: client }) => {
      await this.vat.editorIn(client, sessionId);
      await this.visibleJob(client, context.tenantId, jobId);
      return this.view(client, context.tenantId, jobId);
    });
  }

  async issue(context: VerifiedTenantContext, jobId: string, sessionId: string, raw: unknown) {
    const parsed = stageInvoiceIssueV1.safeParse(raw);
    if (!parsed.success) throw new StageInvoiceError("STAGE_INVOICE_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const editor = await this.vat.editorIn(client, sessionId);
      await this.visibleJob(client, context.tenantId, jobId);
      const requestDigest = digest({ v: command.version, jobId, editor, quoteRevisionId: command.quoteRevisionId,
        stageIndex: command.stageIndex, draftNo: command.draftNo, issuedOn: command.issuedOn });
      // Codex P2: the gate's command lock comes first, so a second try of this command waits for the first and then
      // replays its invoice, rather than reading the draft as already issued.
      await client.query("SELECT pg_advisory_xact_lock(hashtext('v2_invoice_vat_checklist:' || $1))", [command.commandId]);
      const prior = await this.stageByCommand(client, context.tenantId, command.commandId);
      if (prior) {
        if (prior.requestDigest !== requestDigest) throw new StageInvoiceError("STAGE_INVOICE_COMMAND_CONFLICT");
        // Same command, same answers: the issued invoice comes back unchanged.
        await this.vat.gateIn(database, editor, context.tenantId, jobId, command.commandId, standardAccount, command.checklist, requestDigest,
          `SELECT 1 FROM app.v2_stage_invoice WHERE tenant_id = $1 AND command_id = $2`);
        return { invoice: publicStage(prior), ...await this.view(client, context.tenantId, jobId) };
      }
      const { rows: [draft] } = await client.query<{ amount: string; withdrawn: boolean; issued: boolean }>(`
        SELECT d.amount_pence::text AS amount,
          EXISTS (SELECT FROM app.v2_stage_invoice_draft_withdrawal w WHERE (w.tenant_id, w.job_id, w.quote_revision_id, w.stage_index, w.draft_no)
            = (d.tenant_id, d.job_id, d.quote_revision_id, d.stage_index, d.draft_no)) AS withdrawn,
          EXISTS (SELECT FROM app.v2_stage_invoice s WHERE (s.tenant_id, s.job_id, s.quote_revision_id, s.stage_index, s.draft_no)
            = (d.tenant_id, d.job_id, d.quote_revision_id, d.stage_index, d.draft_no)) AS issued
        FROM app.v2_stage_invoice_draft d
        WHERE (d.tenant_id, d.job_id, d.quote_revision_id, d.stage_index, d.draft_no) = ($1, $2, $3, $4, $5)`,
      [context.tenantId, jobId, command.quoteRevisionId, command.stageIndex, command.draftNo]);
      if (!draft || draft.withdrawn) throw new StageInvoiceError("STAGE_DRAFT_NOT_LIVE");
      if (draft.issued) throw new StageInvoiceError("STAGE_DRAFT_ALREADY_ISSUED");
      // The checklist's audit event waits until after the insert, so this issue takes its locks in the same order as the
      // final invoice and a number-run setting (the job's issue lock, then the run, then the audit head): no deadlock.
      const { vatNumber, registrationRevision, auditEvent } = await this.vat.gateIn(database, editor, context.tenantId, jobId,
        command.commandId, standardAccount, command.checklist, requestDigest, `SELECT 1 FROM app.v2_stage_invoice WHERE tenant_id = $1 AND command_id = $2`,
        { deferAudit: true });
      const net = BigInt(draft.amount), tax = stageTax(net, vatNumber), id = randomUUID();
      // Codex P1 (AGENTS 5.3): pressing Issue creates and approves the Decision for this exact issue in the same
      // transaction, through 2322's routine (runtime can't write approvals); the insert's trigger checks it.
      const { rows: [approval] } = await client.query<{ authorizationId: string }>(
        `SELECT app.v2_stage_invoice_approve($1, $2, $3, $4) AS "authorizationId"`,
        [jobId, command.commandId, command.draftNo, String(net + tax)]);
      const inserted = await client.query<{ id: string }>(`
        INSERT INTO app.v2_stage_invoice (tenant_id, firm_key, id, job_id, quote_revision_id, stage_index, draft_no, command_id,
          request_digest, issued_on, vat_number, registration_revision, net_pence, tax_pence, total_pence, actor_membership_id,
          authorization_id)
        VALUES ($1, app.current_firm_profile_key(), $2, $3, $4, $5, $6, $7, $8, $9::date, $10, $11, $12, $13, $14, $15, $16)
        RETURNING id`, [context.tenantId, id, jobId, command.quoteRevisionId, command.stageIndex, command.draftNo, command.commandId,
        requestDigest, command.issuedOn, vatNumber, registrationRevision, String(net), String(tax), String(net + tax), editor,
        approval!.authorizationId]).catch(mapIssueError);
      const issued = (await this.stageByCommand(client, context.tenantId, command.commandId))!;
      // PILOT-INVOICE (pilot only): the plain invoice is frozen in this transaction; a missing detail refuses the issue.
      if (v2FeatureMode(process.env) === "pilot") await freezePilotStageInvoice(database, context.tenantId, jobId, inserted.rows[0]!.id, command.billingAddress);
      await appendAuditBatch(database, [...(auditEvent ? [auditEvent] : []), { id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`,
        eventType: "v2.stage_invoice.raised", subjectType: "job", subjectRef: jobId,
        payload: { references: { stageInvoiceId: inserted.rows[0]!.id, invoiceNumber: issued.invoiceNumber, commandId: command.commandId,
          stageIndex: String(command.stageIndex), draftNo: String(command.draftNo), netPence: issued.netPence, taxPence: issued.taxPence },
        hashes: { request: requestDigest }, classifications: { action: "financial", environment: "operational" } } }]);
      return { invoice: publicStage(issued), ...await this.view(client, context.tenantId, jobId) };
    });
  }

  async recordReceipt(context: VerifiedTenantContext, jobId: string, sessionId: string, raw: unknown) {
    const parsed = stageReceiptRecordV1.safeParse(raw);
    if (!parsed.success) throw new StageInvoiceError("STAGE_INVOICE_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const editor = await this.vat.editorIn(client, sessionId);
      await this.visibleJob(client, context.tenantId, jobId);
      const requestDigest = digest({ v: command.version, jobId, editor, invoice: command.stageInvoiceId, paidOn: command.paidOn,
        amount: command.amountPence, method: command.method, reference: command.reference });
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${context.tenantId}:v2-stage-receipt:${command.stageInvoiceId}`]);
      const { rows: [prior] } = await client.query<{ id: string; requestDigest: string }>(`SELECT id, request_digest AS "requestDigest"
        FROM app.v2_stage_invoice_payment WHERE tenant_id = $1 AND command_id = $2`, [context.tenantId, command.commandId]);
      if (prior) {
        if (prior.requestDigest !== requestDigest) throw new StageInvoiceError("STAGE_INVOICE_COMMAND_CONFLICT");
        return { paymentId: prior.id, ...await this.view(client, context.tenantId, jobId) };
      }
      const { rows: [invoice] } = await client.query<{ active: string }>(`SELECT coalesce((SELECT sum(p.amount_pence)
          FROM app.v2_stage_invoice_payment p WHERE (p.tenant_id, p.stage_invoice_id) = (s.tenant_id, s.id)
          AND NOT EXISTS (SELECT FROM app.v2_stage_invoice_payment_reversal r WHERE (r.tenant_id, r.payment_id) = (p.tenant_id, p.id))), 0)::text AS active
        FROM app.v2_stage_invoice s WHERE (s.tenant_id, s.job_id, s.id) = ($1, $2, $3)`, [context.tenantId, jobId, command.stageInvoiceId]);
      if (!invoice) throw new PracticeAccessError("NOT_FOUND");
      // Main's limit: active receipts on one invoice stay at or under £10bn. More than the total is kept as credit.
      if (BigInt(invoice.active) + BigInt(command.amountPence) > 1_000_000_000_000n) throw new StageInvoiceError("RECEIPT_TOTAL_LIMIT");
      const id = randomUUID();
      await client.query(`INSERT INTO app.v2_stage_invoice_payment (tenant_id, firm_key, id, job_id, stage_invoice_id, command_id,
          request_digest, paid_on, amount_pence, method, reference, actor_membership_id)
        VALUES ($1, app.current_firm_profile_key(), $2, $3, $4, $5, $6, $7::date, $8, $9, $10, $11)`,
      [context.tenantId, id, jobId, command.stageInvoiceId, command.commandId, requestDigest, command.paidOn,
        String(command.amountPence), command.method, command.reference, editor]);
      await appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`,
        eventType: "v2.stage_receipt.recorded", subjectType: "job", subjectRef: jobId,
        payload: { references: { paymentId: id, stageInvoiceId: command.stageInvoiceId, commandId: command.commandId,
          amountPence: String(command.amountPence) }, hashes: { request: requestDigest },
        classifications: { action: "financial", environment: "operational" } } }]);
      return { paymentId: id, ...await this.view(client, context.tenantId, jobId) };
    });
  }

  async reverseReceipt(context: VerifiedTenantContext, jobId: string, sessionId: string, raw: unknown) {
    const parsed = stageReceiptReverseV1.safeParse(raw);
    if (!parsed.success) throw new StageInvoiceError("STAGE_INVOICE_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const editor = await this.vat.editorIn(client, sessionId);
      await this.visibleJob(client, context.tenantId, jobId);
      const requestDigest = digest({ v: command.version, jobId, editor, payment: command.paymentId, reason: command.reason });
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${context.tenantId}:v2-stage-reversal:${command.paymentId}`]);
      const { rows: [prior] } = await client.query<{ paymentId: string; requestDigest: string; commandId: string }>(`
        SELECT payment_id AS "paymentId", request_digest AS "requestDigest", command_id AS "commandId"
        FROM app.v2_stage_invoice_payment_reversal WHERE tenant_id = $1 AND (command_id = $2 OR payment_id = $3)`,
      [context.tenantId, command.commandId, command.paymentId]);
      if (prior) {
        if (prior.commandId !== command.commandId) throw new StageInvoiceError("STAGE_PAYMENT_ALREADY_REVERSED");
        if (prior.requestDigest !== requestDigest) throw new StageInvoiceError("STAGE_INVOICE_COMMAND_CONFLICT");
        return this.view(client, context.tenantId, jobId);
      }
      // The firm's own payment on this job (RLS hides any other firm's, so it reads as not found).
      const { rowCount } = await client.query(`SELECT 1 FROM app.v2_stage_invoice_payment WHERE (tenant_id, job_id, id) = ($1, $2, $3)`,
        [context.tenantId, jobId, command.paymentId]);
      if (!rowCount) throw new PracticeAccessError("NOT_FOUND");
      await client.query(`INSERT INTO app.v2_stage_invoice_payment_reversal (tenant_id, firm_key, payment_id, command_id, request_digest,
          reason, actor_membership_id) VALUES ($1, app.current_firm_profile_key(), $2, $3, $4, $5, $6)`,
      [context.tenantId, command.paymentId, command.commandId, requestDigest, command.reason, editor]);
      await appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`,
        eventType: "v2.stage_receipt.reversed", subjectType: "job", subjectRef: jobId,
        payload: { references: { paymentId: command.paymentId, commandId: command.commandId }, hashes: { request: requestDigest },
          classifications: { action: "financial", environment: "operational" } } }]);
      return this.view(client, context.tenantId, jobId);
    });
  }

  /** CREDIT-NOTE B: the figures a credit would take off a stage invoice, so the builder sees them before issuing. */
  async previewCredit(context: VerifiedTenantContext, jobId: string, sessionId: string, raw: unknown) {
    const parsed = stageCreditPreviewV1.safeParse(raw);
    if (!parsed.success) throw new StageInvoiceError("STAGE_INVOICE_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async ({ $client: client }) => {
      await this.vat.editorIn(client, sessionId);
      await this.visibleJob(client, context.tenantId, jobId);
      const { stage, tax } = await this.creditFigures(client, context.tenantId, jobId, command.stageInvoiceId, BigInt(command.netPence));
      const net = BigInt(command.netPence);
      return { stageInvoiceId: stage.id, invoiceNumber: stage.invoiceNumber, vatNumber: stage.vatNumber,
        netPence: String(net), taxPence: String(tax), totalPence: String(net + tax),
        leftNetPence: String(BigInt(stage.netPence) - BigInt(stage.creditedNetPence) - net) };
    });
  }

  /**
   * CREDIT-NOTE B (2373): a credit note against one issued deposit or stage invoice, before the job's final invoice. The
   * press of Issue approves this exact credit (2373's routine) and the insert checks the amount, VAT and approval again
   * under the job's issue lock. In the pilot the plain credit note is frozen in the same transaction.
   */
  async issueCredit(context: VerifiedTenantContext, jobId: string, sessionId: string, raw: unknown) {
    const parsed = stageCreditIssueV1.safeParse(raw);
    if (!parsed.success) throw new StageInvoiceError("STAGE_INVOICE_INVALID");
    const command = parsed.data;
    return withTenant(this.pool, context, async database => {
      const { $client: client } = database;
      const editor = await this.vat.editorIn(client, sessionId);
      await this.visibleJob(client, context.tenantId, jobId);
      const requestDigest = digest({ v: command.version, jobId, editor, stage: command.stageInvoiceId, net: command.netPence,
        tax: command.taxPence, reason: command.reason });
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${context.tenantId}:v2-stage-credit:${command.commandId}`]);
      const { rows: [prior] } = await client.query<CreditRow>(`SELECT ${creditColumns} FROM app.v2_stage_credit_note c
        WHERE c.tenant_id = $1 AND c.command_id = $2`, [context.tenantId, command.commandId]);
      if (prior) {
        if (prior.requestDigest !== requestDigest) throw new StageInvoiceError("STAGE_INVOICE_COMMAND_CONFLICT");
        return { credit: publicCredit(prior), ...await this.view(client, context.tenantId, jobId) };
      }
      const net = BigInt(command.netPence);
      const { tax } = await this.creditFigures(client, context.tenantId, jobId, command.stageInvoiceId, net);
      // The builder saw other figures (another credit came first): nothing is issued, and they preview again.
      if (tax !== BigInt(command.taxPence)) throw new StageInvoiceError("STAGE_CREDIT_VAT_CHANGED");
      const id = randomUUID();
      const { rows: [approval] } = await client.query<{ authorizationId: string }>(
        `SELECT app.v2_stage_credit_approve($1, $2, $3, $4, $5, $6, $7, $8) AS "authorizationId"`,
        [jobId, command.stageInvoiceId, command.commandId, requestDigest, String(net), String(tax), command.reason,
          createHash("sha256").update(sessionId).digest("hex")]);
      await client.query(`INSERT INTO app.v2_stage_credit_note (tenant_id, firm_key, id, job_id, stage_invoice_id, command_id,
          request_digest, reason, net_pence, tax_pence, total_pence, actor_membership_id, authorization_id)
        VALUES ($1, app.current_firm_profile_key(), $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [context.tenantId, id, jobId, command.stageInvoiceId, command.commandId, requestDigest, command.reason, String(net),
        String(tax), String(net + tax), editor, approval!.authorizationId]).catch(mapCreditError);
      // The plain copy first (pilot), so the credit note read back says it has one.
      if (v2FeatureMode(process.env) === "pilot") await freezePilotStageCreditNote(database, context.tenantId, jobId, id);
      const { rows: [issued] } = await client.query<CreditRow>(`SELECT ${creditColumns} FROM app.v2_stage_credit_note c
        WHERE (c.tenant_id, c.id) = ($1, $2)`, [context.tenantId, id]);
      await appendAuditBatch(database, [{ id: randomUUID(), version: "audit.v1", actorRef: `membership:${editor}`,
        eventType: "v2.stage_credit.raised", subjectType: "job", subjectRef: jobId,
        payload: { references: { creditNoteId: id, creditNumber: issued!.number, stageInvoiceId: command.stageInvoiceId,
          commandId: command.commandId, netPence: issued!.netPence, taxPence: issued!.taxPence },
        hashes: { request: requestDigest }, classifications: { action: "financial", environment: "operational" } } }]);
      return { credit: publicCredit(issued!), ...await this.view(client, context.tenantId, jobId) };
    });
  }

  /** The stage invoice (the firm's own, on this job), refused after the final invoice or past what is left, and the VAT. */
  private async creditFigures(client: Pick<PoolClient, "query">, tenantId: string, jobId: string, stageInvoiceId: string, net: bigint) {
    const { rows: [stage] } = await client.query<StageRow>(`SELECT ${stageColumns} FROM app.v2_stage_invoice s
      WHERE (s.tenant_id, s.job_id, s.id) = ($1, $2, $3)`, [tenantId, jobId, stageInvoiceId]);
    if (!stage) throw new PracticeAccessError("NOT_FOUND");
    const { rowCount } = await client.query("SELECT 1 FROM app.customer_invoice WHERE (tenant_id, job_id) = ($1, $2) LIMIT 1", [tenantId, jobId]);
    if (rowCount) throw new StageInvoiceError("STAGE_CREDIT_AFTER_FINAL");
    if (v2FeatureMode(process.env) === "pilot" && !stage.paper) throw new StageInvoiceError("STAGE_CREDIT_NO_COPY");
    const tax = stageCreditTax({ netPence: BigInt(stage.netPence), taxPence: BigInt(stage.taxPence), vatNumber: stage.vatNumber },
      BigInt(stage.creditedNetPence), BigInt(stage.creditedTaxPence), net);
    if (tax === null) throw new StageInvoiceError("CREDIT_EXCEEDS_AVAILABLE_AMOUNT");
    if (!stageCreditCountAllowed(Number(stage.creditCount), BigInt(stage.netPence) - BigInt(stage.creditedNetPence) === net)) {
      throw new StageInvoiceError("STAGE_CREDIT_LIMIT");
    }
    return { stage, tax };
  }

  /**
   * The job's stage invoices with what is paid and owed, and the final invoice as the customer is charged: its full
   * value, less each issued stage invoice copied from its row, and the net and VAT now due.
   */
  private async view(client: Pick<PoolClient, "query">, tenantId: string, jobId: string) {
    const { rows: stages } = await client.query<StageRow>(`SELECT ${stageColumns} FROM app.v2_stage_invoice s
      WHERE (s.tenant_id, s.job_id) = ($1, $2) ORDER BY s.created_at, s.id`, [tenantId, jobId]);
    const { rows: [final] } = await client.query<{ id: string; number: string; netPence: string; taxPence: string; totalPence: string }>(`
      SELECT i.id, i.invoice_number AS number, i.net_pence::text AS "netPence", i.tax_pence::text AS "taxPence",
        i.total_pence::text AS "totalPence"
      FROM app.customer_invoice i WHERE (i.tenant_id, i.job_id) = ($1, $2) ORDER BY i.created_at, i.id LIMIT 1`, [tenantId, jobId]);
    // PILOT-RECEIPTS: each stage invoice's recorded payments, newest last, so the builder can see and put right what they
    // recorded. A reversed payment stays listed with its reason; only unreversed ones count in paidPence.
    const { rows: receipts } = await client.query<{ id: string; stageInvoiceId: string; paidOn: string; amountPence: string;
      method: string; reference: string; reversalReason: string | null }>(`
      SELECT p.id, p.stage_invoice_id AS "stageInvoiceId", to_char(p.paid_on, 'YYYY-MM-DD') AS "paidOn",
        p.amount_pence::text AS "amountPence", p.method, p.reference, r.reason AS "reversalReason"
      FROM app.v2_stage_invoice_payment p
      LEFT JOIN app.v2_stage_invoice_payment_reversal r ON (r.tenant_id, r.payment_id) = (p.tenant_id, p.id)
      WHERE (p.tenant_id, p.job_id) = ($1, $2) ORDER BY p.created_at, p.id`, [tenantId, jobId]);
    // CREDIT-NOTE B: each stage invoice's credit notes, oldest first.
    const { rows: credits } = await client.query<CreditRow>(`SELECT ${creditColumns} FROM app.v2_stage_credit_note c
      WHERE (c.tenant_id, c.job_id) = ($1, $2) ORDER BY c.created_at, c.id`, [tenantId, jobId]);
    return { stageInvoices: stages.map(row => ({ ...publicStage(row), receipts: receipts.filter(r => r.stageInvoiceId === row.id)
      .map(({ stageInvoiceId: _, reversalReason, ...rest }) => ({ ...rest, reversed: reversalReason !== null,
        ...(reversalReason !== null ? { reversalReason } : {}) })),
      credits: credits.filter(c => c.stageInvoiceId === row.id).map(publicCredit) })),
      finalInvoice: final ? await finalWithDeductions(client, tenantId, final) : null };
  }

  private async stageByCommand(client: Pick<PoolClient, "query">, tenantId: string, commandId: string) {
    const { rows: [row] } = await client.query<StageRow>(`SELECT ${stageColumns} FROM app.v2_stage_invoice s
      WHERE s.tenant_id = $1 AND s.command_id = $2`, [tenantId, commandId]);
    return row ?? null;
  }

  private async visibleJob(client: Pick<PoolClient, "query">, tenantId: string, jobId: string) {
    const { rowCount } = await client.query("SELECT 1 FROM app.job WHERE (tenant_id, id) = ($1, $2)", [tenantId, jobId]);
    if (!rowCount) throw new PracticeAccessError("NOT_FOUND");
  }
}

const standardAccount = { currency: "GBP", taxPolicyVersion: V2_STANDARD_TAX_POLICY };

function mapIssueError(error: { message?: string; code?: string }): never {
  for (const code of ["STAGE_INVOICE_AFTER_FINAL", "STAGE_DRAFT_NOT_LIVE", "INVOICE_NUMBER_RUN_REQUIRED", "INVOICE_NUMBER_RUN_EXHAUSTED"] as const) {
    if (error?.message === code) throw new StageInvoiceError(code);
  }
  // Q152 (2324): the job already has invoices issued under the other VAT registration; one job never mixes them.
  if (error?.message === "JOB_VAT_MODE_CHANGED") throw new VatGateError("JOB_VAT_MODE_CHANGED", V2_VAT_REFUSALS.JOB_VAT_MODE_CHANGED);
  if (error?.code === "23505") throw new StageInvoiceError("STAGE_DRAFT_ALREADY_ISSUED");
  throw error;
}

function mapCreditError(error: { message?: string; code?: string }): never {
  for (const code of ["STAGE_CREDIT_AFTER_FINAL", "CREDIT_EXCEEDS_AVAILABLE_AMOUNT", "STAGE_CREDIT_VAT_CHANGED", "STAGE_CREDIT_LIMIT",
    "INVOICE_NUMBER_RUN_REQUIRED", "INVOICE_NUMBER_RUN_EXHAUSTED"] as const) {
    if (error?.message === code) throw new StageInvoiceError(code);
  }
  if (error?.message === "STAGE_INVOICE_NOT_FOUND") throw new PracticeAccessError("NOT_FOUND");
  throw error;
}

/** A final invoice as charged: full figures, the deductions copied from each stage invoice, and what is now due. */
export async function finalWithDeductions(client: Pick<PoolClient, "query">, tenantId: string,
  final: { id: string; number: string; netPence: string; taxPence: string; totalPence: string }) {
  const { rows: deductions } = await client.query<{ stageInvoiceId: string; number: string; netPence: string; taxPence: string }>(`
    SELECT stage_invoice_id AS "stageInvoiceId", stage_invoice_number AS number, net_pence::text AS "netPence",
      tax_pence::text AS "taxPence" FROM app.v2_final_invoice_deduction WHERE (tenant_id, final_invoice_id) = ($1, $2)
    ORDER BY created_at, stage_invoice_number`, [tenantId, final.id]);
  const lessNet = deductions.reduce((sum, row) => sum + BigInt(row.netPence), 0n);
  const lessTax = deductions.reduce((sum, row) => sum + BigInt(row.taxPence), 0n);
  const netDue = BigInt(final.netPence) - lessNet, taxDue = BigInt(final.taxPence) - lessTax;
  return { id: final.id, number: final.number, fullNetPence: final.netPence, fullTaxPence: final.taxPence,
    fullTotalPence: final.totalPence, less: deductions, netDuePence: String(netDue), taxDuePence: String(taxDue),
    totalDuePence: String(netDue + taxDue) };
}

export type StageInvoiceTransaction = TenantTransaction;
