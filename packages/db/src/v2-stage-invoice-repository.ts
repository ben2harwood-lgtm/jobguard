import { createHash, randomUUID } from "node:crypto";
import { V2_STANDARD_TAX_POLICY, V2_VAT_REFUSALS, pilotBillingAddressV1, v2FeatureMode, v2VatChecklistV1 } from "@jobguard/core";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { appendAuditBatch } from "./audit.js";
import { PracticeAccessError } from "./practice-session.js";
import { withTenant, type TenantTransaction, type VerifiedTenantContext } from "./tenant-context.js";
import { VatGateError, VatGateRepository } from "./v2-vat-gate-repository.js";
import { freezePilotStageInvoice } from "./v2-pilot-invoice-repository.js";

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

export type StageInvoiceErrorCode = "STAGE_INVOICE_INVALID" | "STAGE_INVOICE_COMMAND_CONFLICT" | "STAGE_DRAFT_NOT_LIVE" |
  "STAGE_INVOICE_AFTER_FINAL" | "STAGE_DRAFT_ALREADY_ISSUED" | "INVOICE_NUMBER_RUN_REQUIRED" | "RECEIPT_TOTAL_LIMIT" |
  "STAGE_PAYMENT_ALREADY_REVERSED" | "STAGE_INVOICE_CREDIT_NOT_AVAILABLE" | "INVOICE_NUMBER_RUN_EXHAUSTED" |
  /** CW-46: stage and deposit invoices aren't issued in the V2 pilot until PILOT-INVOICE brings the real paper. */
  "PILOT_INVOICE_NOT_YET";
export class StageInvoiceError extends Error {
  constructor(readonly code: StageInvoiceErrorCode) { super(code); }
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Main's standard rate on a stage net: net / 5, half up (candidate_m1_standard_v1). */
export const stageVat = (net: bigint) => (net * 2n + 5n) / 10n;
/** Q152: a builder who isn't VAT-registered (no VAT number on the issue) charges net only. */
const stageTax = (net: bigint, vatNumber: string | null) => vatNumber === null ? 0n : stageVat(net);

type StageRow = { id: string; jobId: string; quoteRevisionId: string; stageIndex: number; draftNo: number; commandId: string;
  requestDigest: string; invoiceNumber: string; issuedOn: string; vatNumber: string | null; netPence: string; taxPence: string;
  totalPence: string; paidPence: string };
const stageColumns = `s.id, s.job_id AS "jobId", s.quote_revision_id AS "quoteRevisionId", s.stage_index AS "stageIndex",
  s.draft_no AS "draftNo", s.command_id AS "commandId", s.request_digest AS "requestDigest", s.invoice_number AS "invoiceNumber",
  to_char(s.issued_on, 'YYYY-MM-DD') AS "issuedOn", s.vat_number AS "vatNumber", s.net_pence::text AS "netPence",
  s.tax_pence::text AS "taxPence", s.total_pence::text AS "totalPence",
  coalesce((SELECT sum(p.amount_pence) FROM app.v2_stage_invoice_payment p WHERE (p.tenant_id, p.stage_invoice_id) = (s.tenant_id, s.id)
    AND NOT EXISTS (SELECT FROM app.v2_stage_invoice_payment_reversal r WHERE (r.tenant_id, r.payment_id) = (p.tenant_id, p.id))), 0)::text AS "paidPence"`;

function publicStage(row: StageRow) {
  const total = BigInt(row.totalPence), paid = BigInt(row.paidPence);
  return { id: row.id, number: row.invoiceNumber, issuedOn: row.issuedOn, quoteRevisionId: row.quoteRevisionId,
    stageIndex: row.stageIndex, draftNo: row.draftNo, vatNumber: row.vatNumber, netPence: row.netPence, taxPence: row.taxPence,
    totalPence: row.totalPence, paidPence: row.paidPence,
    balancePence: String(total > paid ? total - paid : 0n), creditPence: String(paid > total ? paid - total : 0n) };
}

/**
 * Q149 / V2-K5B-2 (jobguard_v2_local only). Stage and deposit invoices issued from K5B-1 drafts, their receipts and
 * reversals, and the final invoice's deductions. Builder-only: every write needs the firm's owner credential.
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

  /** Credit notes aren't reachable on V2 yet (Q133), so a stage invoice can't be credited. REAL-ISSUE BLOCKER. */
  async credit(): Promise<never> {
    throw new StageInvoiceError("STAGE_INVOICE_CREDIT_NOT_AVAILABLE");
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
    return { stageInvoices: stages.map(row => ({ ...publicStage(row), receipts: receipts.filter(r => r.stageInvoiceId === row.id)
      .map(({ stageInvoiceId: _, reversalReason, ...rest }) => ({ ...rest, reversed: reversalReason !== null,
        ...(reversalReason !== null ? { reversalReason } : {}) })) })),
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
