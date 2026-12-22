import { describe, expect, it } from "vitest";
import type { PilotInvoiceDocument } from "@jobguard/core";
import { practiceInvoiceResponseV1 } from "./customer-invoice.contracts.js";
import { pilotInvoiceList } from "./pilot-invoice-list.js";

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const final = { id: id(1), number: "GLE-4", issuedOn: "2027-01-20", recipient: "practice-customer@example.invalid", pdfSha256: "a".repeat(64),
  finalAccountRevisionId: id(2), sourceHash: "b".repeat(64), netPence: 60000, taxPence: 12000, totalPence: 72000, balancePence: 54000,
  customerCreditPence: 0, deductedPence: 18000, delivery: "simulated_delivery" as const };
const stage = { id: id(3), number: "GLE-3", totalPence: 18000, paidPence: 0, creditedPence: 0 as const, balancePence: 18000, customerCreditPence: 0 };
const doc = (kind: PilotInvoiceDocument["kind"]) => ({ kind, billTo: { name: "Mr Green", email: "green@example.test",
  address: { addressLines: ["1 Lane"], postcode: "BS1 1AA" } } }) as PilotInvoiceDocument;

describe("PILOT-INVOICE: the invoice list a pilot builder sees", () => {
  it("names the customer from the frozen copy, never the practice placeholder, and marks nothing as delivered", () => {
    const view = pilotInvoiceList(id(9), { invoices: [final], stageInvoices: [stage] }, new Map([[id(1), doc("final")], [id(3), doc("deposit")]]));
    expect(practiceInvoiceResponseV1.parse(view)).toEqual(view);
    expect(view.pilot).toBe(true);
    expect(view.invoices[0]).toMatchObject({ recipient: "green@example.test", delivery: "not_sent", billTo: { name: "Mr Green", email: "green@example.test" },
      totalPence: 72000, deductedPence: 18000, balancePence: 54000 });
    expect(view.stageInvoices![0]).toMatchObject({ kind: "deposit", billTo: { name: "Mr Green", email: "green@example.test" } });
    expect(JSON.stringify(view)).not.toMatch(/example\.invalid|simulated/u);
  });

  it("an invoice with no frozen copy shows no recipient rather than the placeholder", () => {
    const view = pilotInvoiceList(id(9), { invoices: [final] }, new Map());
    expect(view.invoices[0]!.recipient).toBe("");
    expect(view.invoices[0]).not.toHaveProperty("billTo");
    expect(JSON.stringify(view)).not.toMatch(/example\.invalid|simulated/u);
  });

  it("outside review: an invoice issued before copies were kept is still listed with its money, marked as having no PDF", () => {
    const view = pilotInvoiceList(id(9), { invoices: [final], stageInvoices: [stage, { ...stage, id: id(4), number: "GLE-2" }] }, new Map([[id(4), doc("stage")]]));
    expect(practiceInvoiceResponseV1.parse(view)).toEqual(view);
    expect(view.invoices[0]).toMatchObject({ copy: false, totalPence: 72000, balancePence: 54000 });
    expect(view.stageInvoices).toHaveLength(2);
    expect(view.stageInvoices![0]).toMatchObject({ number: "GLE-3", copy: false, totalPence: 18000, balancePence: 18000 });
    expect(view.stageInvoices![0]).not.toHaveProperty("kind");
    expect(view.stageInvoices![1]).toMatchObject({ number: "GLE-2", copy: true, kind: "stage" });
  });
});
