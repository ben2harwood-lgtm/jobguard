import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { jobChangesV1, type JobChanges } from "@jobguard/core";
import { changesSummaryV1, summariseChanges } from "../../../../lib/job-changes-summary";
import { ChangeDetail, Totals } from "./what-changed";

const gbp = (pence: number) => ({ currency: "GBP" as const, pence });
const hash = "a".repeat(64);
const approved = {
  variationId: randomUUID(), scopeItemId: randomUUID(), description: "Fit cupboard", amount: gbp(9500),
  kind: "extra", requestedBy: "builder_capture", inBill: true,
  approval: { revisionId: randomUUID(), approvalId: randomUUID(), revisionHash: hash },
  evidence: { photoIds: [randomUUID()], captureIds: [randomUUID()] },
} satisfies Extract<JobChanges, { differences: unknown }>["differences"][number];
const account = {
  version: "job-changes.v1", jobId: randomUUID(), state: "ready",
  acceptedQuote: { documentId: randomUUID(), revisionId: randomUUID(), contentHash: hash, documentVersion: 1,
    lines: [{ scopeItemId: randomUUID(), description: "Shelves", quantity: "1", unit: "item", net: gbp(38000) }],
    net: gbp(38000), vat: gbp(7600) },
  latestBill: { kind: "issued_invoice", revisionId: randomUUID(), sourceHash: hash, net: gbp(47500), vat: gbp(9500),
    invoice: { id: randomUUID(), number: "INV-42" } },
  netChange: gbp(9500), stages: [],
  differences: [approved, { ...approved, approval: "pending", amount: null, inBill: false },
    { ...approved, variationId: randomUUID(), approval: "declined", inBill: false }],
  credits: [{ id: randomUUID(), number: "CN-1", net: gbp(-500), vat: gbp(-100), total: gbp(-600) }],
  payments: [{ id: randomUUID(), amount: gbp(12000), paidOn: "2026-12-12", reversalId: randomUUID() }],
} satisfies JobChanges;

it("sends only summaries, keeping the billed revision separate from its later proposal", () => {
  const summary = changesSummaryV1.parse(summariseChanges(jobChangesV1.parse(account)));
  if (!("differences" in summary)) throw new Error("Missing summary");
  expect(summary.differences.map(row => [row.status, row.inBill, row.amount?.pence])).toEqual([
    ["approved", true, 9500], ["pending", false, undefined], ["declined", false, 9500],
  ]);
  expect(JSON.stringify(summary)).not.toMatch(/evidence|approvalId|revisionId|requestedBy|credits|payments|INV-42|Shelves/u);
  const totals = renderToStaticMarkup(<Totals summary={summary}/>);
  expect(totals).toMatch(/£380\.00.*£475\.00.*\+£95\.00/u);
});

it("does not turn an absent bill into a zero balance or invent figures for held records", () => {
  const summary = summariseChanges({ ...account, state: "awaiting_bill", latestBill: null, netChange: null });
  if (!("differences" in summary)) throw new Error("Missing summary");
  const totals = renderToStaticMarkup(<Totals summary={summary}/>);
  expect(totals).toContain("No bill yet");
  expect(totals).not.toContain("£0.00");
  for (const state of ["held", "awaiting_acceptance"] as const) {
    const minimal = { jobId: account.jobId, state, version: "job-changes.v1" as const };
    expect(changesSummaryV1.parse(summariseChanges(minimal))).toEqual({ ...minimal, version: "job-changes-summary.v1" });
  }
});

it("shows the approval, linked evidence and invoice-wide credit and reversal only where applicable", () => {
  const html = renderToStaticMarkup(<ChangeDetail row={approved} account={account}/>);
  for (const text of [approved.approval.revisionId, approved.approval.approvalId, ...approved.evidence.photoIds,
    ...approved.evidence.captureIds, "Invoice INV-42", "whole invoice", "Credit CN-1", "−£6.00", "Reversed payment", "£120.00"]) {
    expect(html).toContain(text);
  }
  for (const row of account.differences.slice(1)) {
    const outside = renderToStaticMarkup(<ChangeDetail account={account} row={row}/>);
    expect(outside).toContain("Outside this bill");
    expect(outside).not.toMatch(/INV-42|CN-1|£120|Approved version/u);
  }
});
