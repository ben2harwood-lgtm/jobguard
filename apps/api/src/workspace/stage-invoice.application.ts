import { v2FeatureMode } from "@jobguard/core";
import { PracticeAccessError, StageInvoiceError, StageInvoiceRepository } from "@jobguard/db";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";

export { StageInvoiceError, stageInvoiceIssueV1, stageReceiptRecordV1, stageReceiptReverseV1 } from "@jobguard/db";

// Q149 / V2-K5B-2: issue a K5B-1 stage or deposit draft as a VAT invoice, record and reverse its receipts, and show the
// final invoice less the stage invoices already issued. Builder-only, V2 only.
export class StageInvoiceApplication {
  private readonly access: PracticeAccess;
  private readonly repo: StageInvoiceRepository;

  constructor(pool: Pool, private readonly sessionId?: string) {
    this.access = new PracticeAccess(pool, sessionId);
    this.repo = new StageInvoiceRepository(pool);
  }

  async read(jobId: string) {
    const { context, sessionId } = await this.authorize(jobId);
    return this.repo.read(context, jobId, sessionId);
  }

  async command(jobId: string, raw: unknown) {
    const { context, sessionId } = await this.authorize(jobId);
    switch ((raw as { version?: unknown } | null)?.version) {
      case "v2-stage-invoice.issue.v1":
        // Opened by PILOT-INVOICE (#1717) with the real invoice paper.
        if (v2FeatureMode(process.env) === "pilot") throw new StageInvoiceError("PILOT_INVOICE_NOT_YET");
        return this.repo.issue(context, jobId, sessionId, raw);
      case "v2-stage-receipt.record.v1": return this.repo.recordReceipt(context, jobId, sessionId, raw);
      case "v2-stage-receipt.reverse.v1": return this.repo.reverseReceipt(context, jobId, sessionId, raw);
      case "v2-stage-invoice.credit.v1": return this.repo.credit();
      default:
        // Opened by PILOT-INVOICE (#1717) with the real invoice paper.
        if (v2FeatureMode(process.env) === "pilot") throw new StageInvoiceError("PILOT_INVOICE_NOT_YET");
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
