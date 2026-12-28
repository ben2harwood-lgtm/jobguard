import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DeductionsView, deductionSummary } from "./final-account-deductions";

// G1 walk fault 9 (28 Dec): the final account screen must show the deposit taken off, as the final invoice does.
// The walk's job: deposit FA-1001 £1,072.80 (£894.00 + VAT £178.80); final £3,678.00; balance £2,605.20.
const totals = { netPence: 306_500, taxPence: 61_300 };
const deposit = { id: "a", number: "FA-1001", netPence: "89400", taxPence: "17880", totalPence: "107280" };

describe("G1 fault 9: the final account shows what is already invoiced", () => {
  it("before the final invoice: the deposit is taken off, and £2,605.20 is left to invoice", () => {
    const summary = deductionSummary(totals, { stageInvoices: [deposit], finalInvoice: null })!;
    expect(summary).toEqual({ less: [{ number: "FA-1001", netPence: 89_400, taxPence: 17_880 }], leftNetPence: 217_100, leftTaxPence: 43_420,
      leftTotalPence: 260_520, finalNumber: null });
    const html = renderToStaticMarkup(<DeductionsView summary={summary} vat/>);
    expect(html).toContain("Less invoice FA-1001: <strong>−£1,072.80</strong> (£894.00 + VAT £178.80)");
    expect(html).toContain("Left to invoice: <strong data-testid=\"final-account-left\">£2,605.20</strong>");
  });
  it("after the final invoice: uses that invoice's own deductions and says what is due on it", () => {
    const summary = deductionSummary(totals, { stageInvoices: [deposit, { ...deposit, id: "b", number: "FA-1004" }],
      finalInvoice: { number: "FA-1002", less: [{ stageInvoiceId: "a", number: "FA-1001", netPence: "89400", taxPence: "17880" }] } })!;
    expect(summary.less.map(row => row.number)).toEqual(["FA-1001"]);
    expect(summary.leftTotalPence).toBe(260_520);
    const html = renderToStaticMarkup(<DeductionsView summary={summary} vat/>);
    expect(html).toContain("Taken off final invoice FA-1002");
    expect(html).toContain("Due on the final invoice");
  });
  it("shows nothing with no deposit or stage invoice, and no VAT words for a builder who isn't VAT-registered", () => {
    expect(deductionSummary(totals, { stageInvoices: [] })).toBeNull();
    const summary = deductionSummary({ netPence: 300_000, taxPence: 0 }, { stageInvoices: [{ ...deposit, taxPence: "0", totalPence: "89400" }] })!;
    const html = renderToStaticMarkup(<DeductionsView summary={summary} vat={false}/>);
    expect(html).toContain("Less invoice FA-1001: <strong>−£894.00</strong></li>");
    expect(html).not.toContain("VAT");
    expect(summary.leftTotalPence).toBe(210_600);
  });
});
