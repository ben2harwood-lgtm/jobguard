import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

// CW-46: in the V2 pilot no invoice or credit note paper is issued, and no invoice number is taken, until PILOT-INVOICE
// (#1717) brings the real paper. Stage and deposit invoices and main's customer invoices and credit notes are refused
// after the firm check and before any write. Receipts still pass through.
const job = vi.fn(async () => ({ context: { tenantId: "t" }, digest: "d".repeat(64) }));
vi.mock("../practice-access.js", () => ({ PracticeAccess: class { job = job; } }));
const issue = vi.fn(), recordReceipt = vi.fn(), withTenant = vi.fn();
vi.mock("@jobguard/db", async importOriginal => ({ ...await importOriginal<object>(),
  StageInvoiceRepository: class { issue = issue; recordReceipt = recordReceipt; read = vi.fn(); reverseReceipt = vi.fn(); credit = vi.fn(); },
  GuardedPracticeInvoiceRepository: class {}, withTenant }));
const { StageInvoiceApplication } = await import("./stage-invoice.application.js");
const { CustomerInvoiceApplication } = await import("../customer-invoice.application.js");
const jobId = "10000000-0000-4000-8000-000000000002";
const session = "practice-session.v1.fictional";
const stage = () => new StageInvoiceApplication({} as Pool, session);
const pilot = () => { vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge"); };

afterEach(() => { vi.unstubAllEnvs(); for (const mock of [job, issue, recordReceipt, withTenant]) mock.mockClear(); });

describe("CW-46: invoice paper stays off in the V2 pilot", () => {
  it("refuses a stage or deposit invoice after the firm check and before the repository", async () => {
    pilot();
    for (const raw of [{ version: "v2-stage-invoice.issue.v1" }, { anything: true }])
      await expect(stage().command(jobId, raw)).rejects.toMatchObject({ code: "PILOT_INVOICE_NOT_YET" });
    expect(job).toHaveBeenCalledTimes(2); expect(issue).not.toHaveBeenCalled();
  });
  it("still records a stage receipt in the pilot, and still issues in the rehearsal", async () => {
    pilot();
    await stage().command(jobId, { version: "v2-stage-receipt.record.v1" });
    expect(recordReceipt).toHaveBeenCalledTimes(1);
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    await stage().command(jobId, { version: "v2-stage-invoice.issue.v1" });
    expect(issue).toHaveBeenCalledTimes(1);
  });
  it("refuses main's customer invoice and credit note issue after the firm check and before any database call", async () => {
    pilot();
    const app = new CustomerInvoiceApplication({} as Pool, session);
    await expect(app.issue(jobId, {})).rejects.toThrow("PILOT_INVOICE_NOT_YET");
    await expect(app.issueCredit(jobId, {})).rejects.toThrow("PILOT_INVOICE_NOT_YET");
    expect(job).toHaveBeenCalledTimes(2); expect(withTenant).not.toHaveBeenCalled();
  });
});
