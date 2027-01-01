import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { PracticeAccessError, VatGateRepository, v2CloseOutPool, withTenant } from "@jobguard/db";
import { V2_VAT_REFUSALS, pilotBillingAddressV1, v2FeatureMode, v2VatChecklistV1 } from "@jobguard/core";
import { z } from "zod";
import { FinalAccountApplication } from "../final-account.application.js";
import { FinalAccountLockApplication } from "../final-account-lock.application.js";
import { lockBoundInvoiceCommandV1 } from "../final-account-lock.contracts.js";
import { FinalCheckApplication } from "../final-check.application.js";
import { PracticeAccess } from "../practice-access.js";
import { ProofApplication } from "../proof/proof.application.js";

// CW-46 close area: the local V2 stack in rehearsal or the pilot.
const localV2 = () => v2FeatureMode(process.env) !== null;
// CW-46 run area opened only this read in the pilot; with the close area every close-out call shares the same gate.
const readOpen = localV2;

export class V2CloseOutError extends Error {
  constructor(readonly code: "WORK_PLAN_EDITOR_REQUIRED" | "CLOSE_OUT_COMMAND_INVALID" | "VAT_CHECKLIST_REQUIRED" |
    "INVOICE_NUMBER_RUN_REQUIRED" | "VAT_REGISTRATION_CHANGED" | "VAT_BUSINESS_CUSTOMER" | "INVOICE_NUMBER_RUN_EXHAUSTED" |
    "SUPPLEMENTARY_INVOICE_NO_NEW_LINES" | "FINAL_INVOICE_FIRST" | "V2_FINAL_DEDUCTIONS_PDF_PENDING" | "JOB_VAT_MODE_CHANGED" | "STAGE_INVOICES_EXCEED_FINAL" |
    "PILOT_INVOICE_NOT_YET",
    readonly reason?: string) { super(code); }
}

/**
 * Q74 V2-G6A: main's practice job authority, then V2's own: the local V2 stack, and the signed-in person's own linked
 * credential passing app.v2_work_plan_editor for this firm. Everything after it is main's own code.
 */
// Main's access object with only its job() replaced, not a subclass: the watchdog route scanner refuses class
// inheritance it can't classify. Main's subject() and command() call this.job(), so they get V2's check too.
function v2CloseOutAccess(v2Pool: Pool, v2SessionId?: string, open: () => boolean = localV2): PracticeAccess {
  const access = new PracticeAccess(v2Pool, v2SessionId);
  const mainJob = access.job.bind(access);
  access.job = async (id: unknown) => {
    if (!open() || !v2SessionId) throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    const auth = await mainJob(id);
    const credential = createHash("sha256").update(v2SessionId).digest("hex");
    const editor = await withTenant(v2Pool, auth.context, async ({ $client: client }) =>
      (await client.query<{ id: string | null }>("SELECT app.v2_work_plan_editor($1) AS id", [credential])).rows[0]?.id ?? null);
    if (!editor) throw new V2CloseOutError("WORK_PLAN_EDITOR_REQUIRED");
    return auth;
  };
  return access;
}

/**
 * V2 close-out: build the final account, answer the proof statement, accept the Final Check terms, record scope
 * dispositions, add a forgotten line at final review, lock, request Final Check, answer its revealed items and issue the lock-bound
 * final invoice. Each command is main's own
 * application method, called with V2's access; main's computation, replay and conflict rules apply unchanged.
 */
export class V2CloseOutApplication {
  private readonly account: FinalAccountApplication;
  private readonly lock: FinalAccountLockApplication;
  private readonly readLock: FinalAccountLockApplication;
  private readonly check: FinalCheckApplication;
  private readonly proof: ProofApplication;
  private readonly pool: Pool;
  private readonly access: PracticeAccess;
  private readonly vat: VatGateRepository;

  constructor(basePool: Pool, private readonly sessionId?: string) {
    const access = v2CloseOutAccess(basePool, sessionId);
    this.access = access;
    this.vat = new VatGateRepository(basePool);
    // Main's applications run on a pool whose transactions also carry this person's own linked credential, which
    // 2222's V2 bodies require on the V2 database. Without a session there is no credential and access refuses.
    const pool = sessionId ? v2CloseOutPool(basePool, createHash("sha256").update(sessionId).digest("hex")) : basePool;
    this.pool = pool;
    this.account = new FinalAccountApplication(pool, sessionId, access);
    this.lock = new FinalAccountLockApplication(pool, sessionId, access);
    this.readLock = new FinalAccountLockApplication(pool, sessionId, v2CloseOutAccess(basePool, sessionId, readOpen));
    this.check = new FinalCheckApplication(pool, sessionId, access);
    this.proof = new ProofApplication(pool, sessionId, access);
  }

  read(jobId: string) { return this.readLock.get(jobId); }
  finalCheck(jobId: string) { return this.check.get(jobId); }

  async command(jobId: string, raw: unknown): Promise<unknown> {
    const version = raw !== null && typeof raw === "object" && "version" in raw ? raw.version : undefined;
    switch (version) {
      case "final-account.assemble.v1": return this.account.build(jobId, raw);
      case "final-check-terms.accept.v1": return this.lock.acceptTerms(jobId, raw);
      case "final-account.disposition.v1": return this.lock.disposition(jobId, raw);
      // A forgotten line found at final review, after site work closed and before the lock (2116 allows its origin).
      case "final-review-extra.v1": return this.lock.reviewExtra(jobId, raw);
      case "final-account.lock.v1": return this.lock.lock(jobId, raw);
      case "final-check-run.request.v1": return this.check.requestRun(jobId, raw);
      // Q154: answering a revealed Final Check item ("not done", "already included" and so on) or confirming it as
      // extra work. Main's own disposition and catch, behind V2's owner and firm check like the rest of close-out.
      case "final-check.disposition.v1": return this.check.disposition(jobId, raw);
      case "final-check.catch.v1": return this.check.confirmCatch(jobId, raw);
      // Q133: on V2 an invoice is issued only through the VAT gate, never main's bare issue command.
      case "lock-bound-invoice.issue.v1": throw new V2CloseOutError("VAT_CHECKLIST_REQUIRED");
      case "v2-final-invoice.issue.v1":
        return this.issueWithVatGate(jobId, raw);
      case "practice-proof-command.v1":
        // Only the "no electrical work" statement: main's generated-proof fixtures stay demo-only.
        if ((raw as { action?: unknown }).action !== "answer_statement") throw new V2CloseOutError("CLOSE_OUT_COMMAND_INVALID");
        return this.proof.command(jobId, raw);
      default: throw new V2CloseOutError("CLOSE_OUT_COMMAND_INVALID");
    }
  }

  private async supplementaryReady(jobId: string, revisionId: string) {
    const practice = await this.access.job(jobId);
    const view = await this.lock.get(jobId);
    const refusal = await supplementaryRefusal(this.pool, practice.context, jobId, revisionId, view.lock?.finalAccountRevisionId ?? null);
    if (refusal) throw refusal;
  }

  /**
   * Q133: the builder's standard-rated checklist, then main's own lock-bound invoice issue, unchanged. A refused
   * checklist writes nothing and leaves the draft and the locked account as they are.
   */
  private async issueWithVatGate(jobId: string, raw: unknown) {
    const parsed = v2InvoiceIssueV1.safeParse(raw);
    if (!parsed.success) throw new V2CloseOutError("CLOSE_OUT_COMMAND_INVALID");
    const { checklist } = parsed.data;
    // Refuse rehearsal forms before any write. VAT-registered pilot firms must confirm the
    // billing address and answer the additional VAT question. The VAT gate checks registration.
    if (v2FeatureMode(process.env) === "pilot" && checklist.vatNumberShown.trim() &&
        (!parsed.data.billingAddress || checklist.adaptationOrMobilityWork === undefined)) {
      throw new V2CloseOutError("PILOT_INVOICE_NOT_YET", "Invoices can't be issued in the pilot yet. Nothing was issued.");
    }
    // Codex round 3: the whole issue command is checked before anything is written, so a bad recipient or date never
    // leaves a committed checklist behind.
    const strict = lockBoundInvoiceCommandV1.safeParse(parsed.data.issue);
    if (!strict.success) throw new V2CloseOutError("CLOSE_OUT_COMMAND_INVALID");
    const issue = strict.data;
    // SUPP-INV (2368): an invoice for extra work agreed after the final invoice ('supplementary') goes through the same
    // VAT check and takes the next number of the same run. Main's routine bills only the lines not yet invoiced.
    // Checked before the VAT answers are saved, so a press too early writes nothing: the final invoice comes first, and
    // the extras must already be in a newer final account than the locked one. The issue routine checks both again.
    if (issue.invoiceKind === "supplementary") await this.supplementaryReady(jobId, issue.finalAccountRevisionId);
    const context = (await this.access.job(jobId)).context;
    const gate = await this.vat.check(context, this.sessionId!, jobId, issue.commandId, issue.finalAccountRevisionId, checklist, issue);
    // Q150: the number comes from the firm's own run (2308); with no run set, the builder is asked to set one first.
    // Q152: no VAT number on the checklist (the builder isn't VAT-registered) means the invoice is net only, and the
    // money cross-check expects VAT 0. A replay returns the checklist's own number, so it stays in the same mode.
    // PILOT-INVOICE: in the pilot the plain invoice is frozen with the issue, carrying the checklist's VAT number.
    const pilot = v2FeatureMode(process.env) === "pilot" ? { vatNumber: gate.vatNumber, ...(parsed.data.billingAddress ? { billingAddress: parsed.data.billingAddress } : {}) } : undefined;
    return this.lock.issueInvoice(jobId, parsed.data.issue, { noVat: gate.vatNumber === null, ...(pilot ? { pilot } : {}) }).catch((error: { message?: string }) => {
      if (error?.message === "INVOICE_NUMBER_RUN_REQUIRED") throw new V2CloseOutError("INVOICE_NUMBER_RUN_REQUIRED");
      if (error?.message === "INVOICE_NUMBER_RUN_EXHAUSTED") throw new V2CloseOutError("INVOICE_NUMBER_RUN_EXHAUSTED",
        "Your invoice numbers have reached 999999999, the last one Complete Works can issue. Nothing was issued.");
      // 2308's hold: the job's customer or paying party is no longer a person, so nothing was issued.
      if (error?.message === "VAT_BUSINESS_CUSTOMER") throw new V2CloseOutError("VAT_BUSINESS_CUSTOMER", V2_VAT_REFUSALS.VAT_BUSINESS_CUSTOMER);
      // 2308's hold: the VAT registration changed between the checklist and the issue, so nothing was issued.
      if (error?.message === "VAT_REGISTRATION_CHANGED") throw new V2CloseOutError("VAT_REGISTRATION_CHANGED",
        "Your VAT registration changed while this invoice was being issued. Nothing was issued. Check the details and try again.");
      // Q152 (2324): the job's stage invoices were issued under the other VAT registration; one job never mixes them.
      if (error?.message === "JOB_VAT_MODE_CHANGED") throw new V2CloseOutError("JOB_VAT_MODE_CHANGED", V2_VAT_REFUSALS.JOB_VAT_MODE_CHANGED);
      // Q149 hold (2322): stage invoices already charged part of the VAT, and the final invoice's paper can't show it yet.
      if (error?.message === "V2_FINAL_DEDUCTIONS_PDF_PENDING") throw new V2CloseOutError("V2_FINAL_DEDUCTIONS_PDF_PENDING",
        "This job has stage invoices. The final invoice can't be issued yet because it doesn't take them off yet. Nothing was issued.");
      // IN-02 (2323): the stage invoices already charged more net or VAT than this final invoice's full amount.
      if (error?.message === "STAGE_INVOICES_EXCEED_FINAL") throw new V2CloseOutError("STAGE_INVOICES_EXCEED_FINAL",
        "The stage invoices already charged more than this final invoice comes to. Nothing was issued. Credit the stage invoice that is too much, then issue the final invoice.");
      throw error;
    });
  }
}

/** SUPP-INV: an invoice for extra work needs the final invoice issued and a final account newer than the locked one. */
async function supplementaryRefusal(pool: Pool, context: Parameters<typeof withTenant>[1], jobId: string, revisionId: string,
  lockedRevisionId: string | null): Promise<V2CloseOutError | null> {
  if (!lockedRevisionId) return new V2CloseOutError("FINAL_INVOICE_FIRST", SUPPLEMENTARY_REFUSALS.FINAL_INVOICE_FIRST);
  const issued = await withTenant(pool, context, async db => (await db.$client.query<{ issued: boolean }>(
    "SELECT EXISTS(SELECT 1 FROM app.customer_invoice WHERE tenant_id = $1 AND job_id = $2) AS issued", [context.tenantId, jobId])).rows[0]?.issued === true);
  if (!issued) return new V2CloseOutError("FINAL_INVOICE_FIRST", SUPPLEMENTARY_REFUSALS.FINAL_INVOICE_FIRST);
  if (revisionId === lockedRevisionId) return new V2CloseOutError("SUPPLEMENTARY_INVOICE_NO_NEW_LINES", SUPPLEMENTARY_REFUSALS.SUPPLEMENTARY_INVOICE_NO_NEW_LINES);
  return null;
}
export const SUPPLEMENTARY_REFUSALS = {
  FINAL_INVOICE_FIRST: "Issue the final invoice first. Extra work agreed after it goes on its own invoice. Nothing was issued.",
  SUPPLEMENTARY_INVOICE_NO_NEW_LINES: "There's no extra work to bill yet. Press \u201cUpdate with approved extras\u201d in the final account first. Nothing was issued.",
} as const;

/** Q133: main's lock-bound issue command, with the builder's VAT checklist beside it. */
export const v2InvoiceIssueV1 = z.strictObject({
  version: z.literal("v2-final-invoice.issue.v1"),
  issue: z.looseObject({ version: z.literal("lock-bound-invoice.issue.v1"), commandId: z.uuid(), finalAccountRevisionId: z.uuid() }),
  checklist: v2VatChecklistV1,
  /** PILOT-INVOICE, pilot only: the billing address the builder confirmed (the site's, or another). Ignored elsewhere. */
  billingAddress: pilotBillingAddressV1.optional(),
});

