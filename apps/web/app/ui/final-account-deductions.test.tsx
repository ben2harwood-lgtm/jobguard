import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DeductionsView, deductionSummary, parseStageRead } from "./final-account-deductions";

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
  it("after the final invoice: uses that invoice's own deductions and figures, even once the account grows (review P1)", () => {
    // The account now holds £500 of extras agreed after the final invoice; they go on their own invoice.
    const grown = { netPence: totals.netPence + 50_000, taxPence: totals.taxPence + 10_000 };
    const summary = deductionSummary(grown, { stageInvoices: [deposit, { ...deposit, id: "b", number: "FA-1004" }],
      finalInvoice: { number: "FA-1002", less: [{ stageInvoiceId: "a", number: "FA-1001", netPence: "89400", taxPence: "17880" }],
        netDuePence: "217100", taxDuePence: "43420", totalDuePence: "260520" } })!;
    expect(summary.less.map(row => row.number)).toEqual(["FA-1001"]);
    expect(summary).toMatchObject({ leftNetPence: 217_100, leftTaxPence: 43_420, leftTotalPence: 260_520, finalNumber: "FA-1002" });
    const html = renderToStaticMarkup(<DeductionsView summary={summary} vat/>);
    expect(html).toContain("Taken off final invoice FA-1002");
    // Review P2: the invoice's total after deductions, never "due" (payments and credit notes are shown in Money).
    expect(html).toContain("Final invoice FA-1002 total, after these: <strong data-testid=\"final-account-left\">£2,605.20</strong>");
    expect(html).not.toContain("Due on");
    // Codex Z10 P1: the saved total, and plainly not a balance.
    expect(html).toContain("This is the invoice&#x27;s total. Payments and credit notes on it aren&#x27;t taken off here.");
  });
  it("before the final invoice, a job invoiced net only adds no VAT, even if the account still carries it (review P2)", () => {
    const summary = deductionSummary(totals, { stageInvoices: [{ ...deposit, taxPence: "0", totalPence: "89400" }] })!;
    expect(summary).toMatchObject({ leftNetPence: 217_100, leftTaxPence: 0, leftTotalPence: 217_100 });
  });
  it("CREDIT-NOTE B: a credited deposit is taken off as it stands after its credit notes, as the final invoice takes it off", () => {
    // £100 + VAT £20 credited on the deposit: £794.00 + VAT £158.80 taken off, so £120 more is left to invoice.
    const credited = { ...deposit, creditedNetPence: "10000", creditedTaxPence: "2000" };
    const summary = deductionSummary(totals, { stageInvoices: [credited], finalInvoice: null })!;
    expect(summary).toEqual({ less: [{ number: "FA-1001", netPence: 79_400, taxPence: 15_880 }], leftNetPence: 227_100, leftTaxPence: 45_420,
      leftTotalPence: 272_520, finalNumber: null });
    expect(renderToStaticMarkup(<DeductionsView summary={summary} vat/>)).toContain("Less invoice FA-1001: <strong>−£952.80</strong>");
  });
  it("CREDIT-NOTE B: a deposit credited in full isn't taken off at all (review P1: the whole job is left to invoice)", () => {
    const whole = { ...deposit, creditedNetPence: "89400", creditedTaxPence: "17880" };
    const second = { id: "b", number: "FA-1003", netPence: "10000", taxPence: "2000", totalPence: "12000" };
    expect(deductionSummary(totals, { stageInvoices: [whole], finalInvoice: null })).toBeNull();
    expect(deductionSummary(totals, { stageInvoices: [whole, second], finalInvoice: null })).toMatchObject({
      less: [{ number: "FA-1003", netPence: 10_000, taxPence: 2_000 }], leftNetPence: 296_500, leftTaxPence: 59_300 });
  });
  it("CREDIT-NOTE B: a stage read whose credited figures aren't whole pence or exceed the invoice is refused", () => {
    expect(parseStageRead({ stageInvoices: [{ ...deposit, creditedNetPence: "10000", creditedTaxPence: "2000" }] })).not.toBeNull();
    expect(parseStageRead({ stageInvoices: [{ ...deposit, creditedNetPence: "1.5" }] })).toBeNull();
    expect(parseStageRead({ stageInvoices: [{ ...deposit, creditedNetPence: "89401" }] })).toBeNull();
    expect(parseStageRead({ stageInvoices: [{ ...deposit, creditedTaxPence: "-1" }] })).toBeNull();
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
