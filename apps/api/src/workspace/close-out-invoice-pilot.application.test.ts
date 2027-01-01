import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

// CW-46 close area: in the pilot a final invoice is refused before the firm check, the VAT gate or the invoice number run
// is touched, because this base's only invoice paper is the rehearsal's sample PDF. PILOT-INVOICE (#1717) opens it with
// the real paper by deleting the line marked "Opened by PILOT-INVOICE (#1717)" in V2CloseOutApplication.command and this test.
const job = vi.fn(async () => ({ context: { tenantId: "t" }, digest: "d".repeat(64) }));
vi.mock("../practice-access.js", () => ({ PracticeAccess: class { job = job; session = vi.fn(); } }));
const check = vi.fn();
vi.mock("@jobguard/db", async importOriginal => ({ ...await importOriginal<object>(), VatGateRepository: class { check = check; } }));
const { V2CloseOutApplication } = await import("./v2-close-out.application.js");
const jobId = "10000000-0000-4000-8000-000000000002";
const issue = { version: "v2-final-invoice.issue.v1",
  issue: { version: "lock-bound-invoice.issue.v1", commandId: "10000000-0000-4000-8000-000000000003", finalAccountRevisionId: "10000000-0000-4000-8000-000000000004",
    expectedSourceHash: "a".repeat(64), invoiceKind: "final", recipient: "practice-customer@example.invalid", issuedOn: "2026-12-23" },
  checklist: { version: "v2-vat-checklist.v1", vatNumberShown: "GB123456782", customer: "private", property: "existing_home",
    energySavingInstall: false, retentionHeld: false } };

afterEach(() => { vi.unstubAllEnvs(); job.mockClear(); check.mockClear(); });

describe("CW-46 close area: final invoice issuing in the V2 pilot", () => {
  it("is refused in the pilot before the firm check, the VAT gate or a number is used", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    const refusal = await new V2CloseOutApplication({} as Pool, "practice-session.v1.fictional").command(jobId, issue).catch(error => error);
    expect(refusal).toMatchObject({ code: "PILOT_INVOICE_NOT_YET", reason: "Invoices can't be issued in the pilot yet. Nothing was issued." });
    expect(job).not.toHaveBeenCalled(); expect(check).not.toHaveBeenCalled();
  });
  it("still goes to the firm check in the rehearsal", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    const refusal = await new V2CloseOutApplication({} as Pool, "practice-session.v1.fictional").command(jobId, issue).catch(error => error);
    expect((refusal as { code?: string })?.code).not.toBe("PILOT_INVOICE_NOT_YET");
    expect(job).toHaveBeenCalledTimes(1);
  });
});

// With #1717, complete pilot requests must still pass the firm check before VAT or numbering.
it.each([
  { ...issue, billingAddress: { kind: "site" }, checklist: { ...issue.checklist, adaptationOrMobilityWork: false } },
  { ...issue, checklist: { ...issue.checklist, vatNumberShown: "" } },
])("refuses a complete pilot form for an inaccessible job before the VAT gate", async request => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  const denied = new Error("JOB_ACCESS_DENIED");
  job.mockRejectedValueOnce(denied);
  await expect(new V2CloseOutApplication({} as Pool, "practice-session.v1.fictional").command(jobId, request)).rejects.toBe(denied);
  expect(job).toHaveBeenCalledWith(jobId);
  expect(check).not.toHaveBeenCalled();
});
