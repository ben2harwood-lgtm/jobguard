import { expect, it } from "vitest";
import { jobChanges, jobChangesV1, type ChangeSources } from "./v2-job-changes.js";

let nextId = 0;
const fixtureId = () => `a0000000-0000-4000-8000-${String(++nextId).padStart(12, "0")}`;

function example(): ChangeSources {
  const jobId = fixtureId(), documentId = fixtureId(), revisionId = fixtureId(), scopeId = fixtureId();
  const extra = fixtureId(), approvalId = fixtureId(), sourceId = fixtureId();
  return {
    jobId,
    accepted: { documentId, revisionId, contentHash: "a".repeat(64), documentVersion: 2, netPence: 38000, taxPence: 7600,
      lines: [{ scopeItemId: scopeId, description: "Shelves", quantity: "4", unit: "item", netPence: 38000 }] },
    bill: { revisionId: fixtureId(), sourceHash: "b".repeat(64), baselineId: documentId, net: "47500", vat: "9500",
      invoiceId: null, invoiceNumber: null, invoiceNet: null, invoiceVat: null, invoiceHash: null },
    lines: [
      { kind: "baseline", scopeId, sourceId: fixtureId(), revisionId, approvalId: null, net: "38000" },
      { kind: "variation", scopeId: extra, sourceId, revisionId: sourceId, approvalId, net: "9500" },
    ],
    variations: [{ variationId: fixtureId(), scopeItemId: extra, description: "Cupboard", origin: "builder_logged",
      revisionId: sourceId, revisionHash: "c".repeat(64), approvalId, declined: false, existing: false, hasParent: false, sameRate: false,
      amount: "9500", photoIds: [fixtureId()], captureIds: [fixtureId()] }],
    stages: [{ kind: "deposit", stageIndex: 0, amount: "11400" }], payments: [], credits: [],
  };
}

it("reconciles net only and preserves the exact billed approval beside a later proposal and a decline", () => {
  const input = example(), original = input.variations[0]!;
  input.variations.push({ ...original, revisionId: fixtureId(), approvalId: null, amount: "10000" },
    { ...original, variationId: fixtureId(), revisionId: fixtureId(), approvalId: null, declined: true, amount: "300" });
  const view = jobChangesV1.parse(jobChanges(input));
  expect(view).toMatchObject({ version: "job-changes.v1", state: "ready", acceptedQuote: { net: { pence: 38000 } },
    latestBill: { kind: "final_account_draft", net: { pence: 47500 }, vat: { pence: 9500 }, invoice: null }, netChange: { pence: 9500 },
    differences: [
      { kind: "extra", requestedBy: "builder_capture", inBill: true, amount: { pence: 9500 },
        approval: { approvalId: original.approvalId, revisionHash: original.revisionHash, revisionId: original.revisionId },
        evidence: { photoIds: original.photoIds, captureIds: original.captureIds } },
      { approval: "pending", inBill: false }, { approval: "declined", inBill: false },
    ] });
});

it("separates an issued invoice's reversed receipt and credit note from work", () => {
  const input = example(), bill = input.bill!;
  Object.assign(bill, { invoiceId: fixtureId(), invoiceNumber: "INV-1", invoiceNet: bill.net, invoiceVat: bill.vat, invoiceHash: bill.sourceHash });
  const reversalId = fixtureId();
  input.payments.push({ id: fixtureId(), amount: "12000", paidOn: "2026-11-20", reversalId });
  input.credits.push({ id: fixtureId(), number: "CN-1", net: "-500", vat: "-100", total: "-600" });
  expect(jobChanges(input)).toMatchObject({ state: "ready", latestBill: { kind: "issued_invoice", invoice: { number: "INV-1" } },
    payments: [{ reversalId, amount: { pence: 12000 } }], credits: [{ number: "CN-1", total: { pence: -600 } }],
    netChange: { pence: 9500 }, differences: [{ kind: "extra" }] });
});

it("keeps a crew-reported omission linked to the original work separate from a credit note", () => {
  const input = example();
  Object.assign(input.variations[0]!, { hasParent: true, amount: "-9500", origin: "site_user" });
  input.lines[1]!.net = "-9500";
  input.bill!.net = "28500";
  input.bill!.vat = "5700";
  expect(jobChanges(input)).toMatchObject({ state: "ready", netChange: { pence: -9500 }, credits: [],
    differences: [{ kind: "omission", requestedBy: "crew_report", inBill: true }] });
});

it("shows unpriced captures without inventing a bill or zero price", () => {
  const input = example();
  input.bill = null;
  input.lines = [];
  Object.assign(input.variations[0]!, { revisionId: null, revisionHash: null, approvalId: null, amount: null });
  expect(jobChanges(input)).toMatchObject({ state: "awaiting_bill", latestBill: null, netChange: null,
    differences: [{ approval: "pending", amount: null, inBill: false }] });
});

it.each([
  [true, true, "9500", "quantity_change"], [true, false, "9500", "price_change"],
  [true, true, "-9500", "omission"], [false, false, "-9500", "credit"],
] as const)("classifies signed scope changes (%s, %s, %s) as %s", (existing, sameRate, amount, kind) => {
  const input = example(), line = input.lines[1]!;
  if (existing) line.scopeId = input.lines[0]!.scopeId;
  Object.assign(input.variations[0]!, { existing, sameRate, amount, scopeItemId: line.scopeId, origin: "client_instruction" });
  line.net = amount;
  input.bill!.net = String(38000n + BigInt(amount));
  input.bill!.vat = String(BigInt(input.bill!.net) / 5n);
  expect(jobChanges(input)).toMatchObject({ state: "ready", netChange: { pence: Number(amount) },
    differences: [{ kind, requestedBy: "customer", inBill: true }] });
});

it("holds without any figures on a penny discrepancy, wrong baseline, missing line or mismatched approval", () => {
  const corruptions: ((source: ChangeSources) => void)[] = [
    x => { x.bill!.net = "47501"; }, x => { x.bill!.baselineId = fixtureId(); },
    x => { x.accepted.lines[0]!.netPence++; }, x => { x.lines.pop(); },
    x => { x.lines[1]!.approvalId = fixtureId(); }, x => { x.variations[0]!.amount = "9499"; },
    x => { x.variations[0]!.revisionId = fixtureId(); }, x => { x.variations[0]!.declined = true; },
    x => { x.lines[0]!.net = "37999"; }, x => { x.lines[1]!.scopeId = fixtureId(); }, x => { x.lines[0]!.revisionId = null; },
    x => { x.lines.push(x.lines[1]!); x.bill!.net = "57000"; },
    x => { Object.assign(x.bill!, { invoiceId: fixtureId(), invoiceHash: x.bill!.sourceHash, invoiceNet: "47501", invoiceVat: "9500" }); },
  ];
  for (const corrupt of corruptions) {
    const input = example();
    corrupt(input);
    expect(jobChanges(input)).toEqual({ version: "job-changes.v1", jobId: input.jobId, state: "held" });
  }
});
