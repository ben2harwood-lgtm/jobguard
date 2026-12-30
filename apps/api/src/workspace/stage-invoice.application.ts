import { renderPilotInvoicePdf, v2FeatureMode } from "@jobguard/core";
import { PilotInvoiceRepository, PracticeAccessError, StageInvoiceError, StageInvoiceRepository, stageInvoiceIssueV1 } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { StageInvoiceError, stageCreditIssueV1, stageCreditPreviewV1, stageInvoiceIssueV1, stageReceiptRecordV1, stageReceiptReverseV1 } from "@jobguard/db";

// Q149 / V2-K5B-2: issue a K5B-1 stage or deposit draft as a VAT invoice, record and reverse its receipts, and show the
// final invoice less the stage invoices already issued. Builder-only, V2 only.
export class StageInvoiceApplication {
  private readonly access: PracticeAccess;
  private readonly repo: StageInvoiceRepository;
  private readonly pilot: PilotInvoiceRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.repo = new StageInvoiceRepository(pool);
    this.pilot = new PilotInvoiceRepository(pool, sessionId);
  }

  /** PILOT-INVOICE: the plain PDF of a stage or deposit invoice (or, CREDIT-NOTE B, a credit note of one), pilot only (rehearsal and practice have no stage PDF). */
  async pdf(jobId: string, invoiceId: string) {
    if (v2FeatureMode(process.env) !== "pilot") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    const { context } = await this.authorize(jobId);
    const document = await this.pilot.document(context, jobId, invoiceId);
    if (document.kind === "final") throw new PracticeAccessError("NOT_FOUND");
    return renderPilotInvoicePdf(document);
  }

  async read(jobId: string) {
    const { context, sessionId } = await this.authorize(jobId);
    return this.repo.read(context, jobId, sessionId);
  }

  async command(jobId: string, raw: unknown) {
    const { context, sessionId } = await this.authorize(jobId);
    switch ((raw as { version?: unknown } | null)?.version) {
      case "v2-stage-receipt.record.v1": return this.repo.recordReceipt(context, jobId, sessionId, raw);
      case "v2-stage-receipt.reverse.v1": return this.repo.reverseReceipt(context, jobId, sessionId, raw);
      // CREDIT-NOTE B (2373): preview and issue a credit note against an issued deposit or stage invoice.
      case "v2-stage-invoice.credit-preview.v1": return this.repo.previewCredit(context, jobId, sessionId, raw);
      case "v2-stage-invoice.credit.v1": return this.repo.issueCredit(context, jobId, sessionId, raw);
      case "v2-stage-invoice.issue.v1":
      default:
        // Only a complete issue command can reach the pilot's transactional invoice freeze.
        if (v2FeatureMode(process.env) === "pilot" && !stageInvoiceIssueV1.safeParse(raw).success)
          throw new StageInvoiceError("PILOT_INVOICE_NOT_YET");
        return this.repo.issue(context, jobId, sessionId, raw);
    }
  }

  private async authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    const { context } = await this.access.job(jobId);
    return { context, sessionId: this.sessionId };
  }
}
