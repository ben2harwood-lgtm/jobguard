import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { V2_ISSUE_UNCONFIRMED, V2InvoiceIssue, billingFrom, v2IssueCommand, v2IssueRefusal, v2StageIssueCommand, extraInvoiceNote } from "./v2-invoice-issue";

vi.mock("./customer-payment-status", () => ({ notifyInvoiceChanged: vi.fn(), INVOICE_CHANGED_EVENT: "invoice-changed" }));

const answers = { customer: "private", property: "existing_home", energySavingInstall: false, retentionHeld: false } as const;

describe("Q133 round 3: the Money screen issues a V2 final invoice through the VAT check", () => {
  it("sends one v2-final-invoice.issue.v1 command bound to the locked account, the firm's VAT number and the answers", () => {
    const command = v2IssueCommand("cmd-1", { id: "rev-1", sourceHash: "a".repeat(64) }, "GB123456789", answers, "2026-12-11");
    expect(command).toEqual({ version: "v2-final-invoice.issue.v1",
      issue: { version: "lock-bound-invoice.issue.v1", commandId: "cmd-1", finalAccountRevisionId: "rev-1", expectedSourceHash: "a".repeat(64),
        invoiceKind: "final", recipient: "practice-customer@example.invalid", issuedOn: "2026-12-11" },
      checklist: { version: "v2-vat-checklist.v1", vatNumberShown: "GB123456789", ...answers } });
  });

  it("shows the server's own refusal words, and plain fallbacks for known codes", () => {
    expect(v2IssueRefusal({ code: "VAT_BUSINESS_CUSTOMER", reason: "This customer is a business." })).toBe("This customer is a business.");
    expect(v2IssueRefusal({ code: "INVOICE_NUMBER_RUN_REQUIRED" })).toMatch(/Set your invoice numbers first/);
    expect(v2IssueRefusal({ code: "STALE_REVISION" })).toMatch(/final account changed/);
    expect(v2IssueRefusal(null)).toMatch(/Nothing was issued/);
    expect(V2_ISSUE_UNCONFIRMED).toMatch(/won't issue it twice/);
  });

  it("renders nothing until it knows the job is on V2", () => {
    expect(renderToStaticMarkup(<V2InvoiceIssue jobId="job-1" locked={null} blocked={false} />)).toBe("");
  });
});

describe("PILOT-INVOICE: in the pilot the builder confirms where the bill goes", () => {
  it("carries the confirmed billing address, and nothing in rehearsal", () => {
    const locked = { id: "rev-1", sourceHash: "a".repeat(64) };
    expect(v2IssueCommand("cmd-1", locked, "GB123456789", answers, "2026-12-11")).not.toHaveProperty("billingAddress");
    expect(v2IssueCommand("cmd-1", locked, "GB123456789", answers, "2026-12-11", { kind: "site" }).billingAddress).toEqual({ kind: "site" });
  });

  it("never assumes the site: an unanswered or incomplete other address gives nothing to send", () => {
    expect(billingFrom("", "", "")).toBeNull();
    expect(billingFrom("site", "", "")).toEqual({ kind: "site" });
    expect(billingFrom("other", "7 Elm Road\n\n Bristol ", " bs6 2bb ")).toEqual({ kind: "other", addressLines: ["7 Elm Road", "Bristol"], postcode: "BS6 2BB" });
    expect(billingFrom("other", "7 Elm Road", "")).toBeNull();
    expect(billingFrom("other", "", "BS6 2BB")).toBeNull();
    expect(billingFrom("other", "a\nb\nc\nd\ne", "BS6 2BB")).toBeNull();
  });
});

describe("PILOT-INVOICE: the pilot's extra reduced and zero rate question", () => {
  it("is sent only when asked", () => {
    const locked = { id: "rev-1", sourceHash: "a".repeat(64) };
    expect(v2IssueCommand("cmd-1", locked, "GB123456789", answers, "2026-12-11").checklist).not.toHaveProperty("adaptationOrMobilityWork");
    expect(v2IssueCommand("cmd-1", locked, "GB123456789", answers, "2026-12-11", { kind: "site" }, false).checklist)
      .toEqual({ version: "v2-vat-checklist.v1", vatNumberShown: "GB123456789", ...answers, adaptationOrMobilityWork: false });
  });
});

describe("PILOT-STAGE-ISSUE: issuing a deposit or stage draft from the Money screen in the pilot", () => {
  const stage = { quoteRevisionId: "11111111-1111-4111-8111-111111111111", stageIndex: 0, draftNo: 2, label: "Deposit", deposit: true };
  const answers = { customer: "private", property: "existing_home", energySavingInstall: false, retentionHeld: false } as const;
  it("sends the exact draft with every VAT answer, the billing address and the adaptation answer", () => {
    expect(v2StageIssueCommand("c1", stage, "GB123456789", answers, "2027-01-05", { kind: "site" }, false)).toEqual({
      version: "v2-stage-invoice.issue.v1", commandId: "c1", quoteRevisionId: stage.quoteRevisionId, stageIndex: 0, draftNo: 2,
      issuedOn: "2027-01-05", billingAddress: { kind: "site" },
      checklist: { version: "v2-vat-checklist.v1", vatNumberShown: "GB123456789", ...answers, adaptationOrMobilityWork: false } });
  });
  it("a builder who isn't VAT-registered sends no VAT number, no address and no adaptation answer", () => {
    const command = v2StageIssueCommand("c2", stage, "", answers, "2027-01-05");
    expect(command).not.toHaveProperty("billingAddress");
    expect(command.checklist).toEqual({ version: "v2-vat-checklist.v1", vatNumberShown: "", ...answers });
  });
  it("says plainly why a stage issue was refused", () => {
    expect(v2IssueRefusal({ code: "STAGE_DRAFT_ALREADY_ISSUED" })).toBe("This draft has already been issued. Reload to see its invoice.");
    expect(v2IssueRefusal({ code: "STAGE_INVOICE_AFTER_FINAL" })).toMatch(/final invoice is already issued/u);
    expect(v2IssueRefusal({ code: "STAGE_DRAFT_NOT_LIVE" })).toMatch(/withdrawn or replaced/u);
  });
});

describe("SUPP-INV: an invoice for extra work agreed after the final invoice", () => {
  it("sends the same command for the newer final account, as kind supplementary", () => {
    const command = v2IssueCommand("cmd-2", { id: "rev-2", sourceHash: "c".repeat(64) }, "GB123456789", answers, "2026-12-23", null, null, "supplementary");
    expect(command.issue).toEqual({ version: "lock-bound-invoice.issue.v1", commandId: "cmd-2", finalAccountRevisionId: "rev-2",
      expectedSourceHash: "c".repeat(64), invoiceKind: "supplementary", recipient: "practice-customer@example.invalid", issuedOn: "2026-12-23" });
    expect(command.checklist).toEqual({ version: "v2-vat-checklist.v1", vatNumberShown: "GB123456789", ...answers });
  });
  it("says plainly why an invoice for extra work was refused", () => {
    expect(v2IssueRefusal({ code: "FINAL_INVOICE_FIRST" })).toMatch(/Issue the final invoice first/);
    expect(v2IssueRefusal({ code: "SUPPLEMENTARY_INVOICE_BASE_REQUIRED" })).toMatch(/Issue the final invoice first/);
    expect(v2IssueRefusal({ code: "SUPPLEMENTARY_INVOICE_NO_NEW_LINES" })).toMatch(/no extra work to bill yet/);
  });
  it("renders nothing until it knows the job is on V2 and its final invoice is issued", () => {
    expect(renderToStaticMarkup(<V2InvoiceIssue jobId="job-1" extra={{ id: "rev-2", sourceHash: "c".repeat(64) }}/>)).toBe("");
  });
});

describe("outside review: one job's invoice history or answers never carry to another job", () => {
  it("the panel is keyed by job, so moving to another job starts it afresh", () => {
    const a = "60000000-0000-4000-8000-00000000000a", b = "60000000-0000-4000-8000-00000000000b";
    const panel = (jobId: string) => V2InvoiceIssue({ jobId, locked: null, blocked: false }) as React.ReactElement;
    expect(panel(a).key).toBe(a);
    expect(panel(b).key).toBe(b);
    expect(panel(a).type).toBe(panel(b).type);
  });
});

describe("outside review: the extras invoice note follows the firm's VAT answer", () => {
  it("mentions VAT only for a VAT-registered builder", () => {
    expect(extraInvoiceNote(true)).toBe("The extra work agreed after the final invoice goes on its own invoice, with its own number and VAT.");
    expect(extraInvoiceNote(false)).toBe("The extra work agreed after the final invoice goes on its own invoice, with its own number.");
  });
});
