import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { V2_ISSUE_UNCONFIRMED, V2InvoiceIssue, billingFrom, v2IssueCommand, v2IssueRefusal } from "./v2-invoice-issue";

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

describe("outside review: one job's invoice history or answers never carry to another job", () => {
  it("the panel is keyed by job, so moving to another job starts it afresh", () => {
    const a = "60000000-0000-4000-8000-00000000000a", b = "60000000-0000-4000-8000-00000000000b";
    const panel = (jobId: string) => V2InvoiceIssue({ jobId, locked: null, blocked: false }) as React.ReactElement;
    expect(panel(a).key).toBe(a);
    expect(panel(b).key).toBe(b);
    expect(panel(a).type).toBe(panel(b).type);
  });
});
