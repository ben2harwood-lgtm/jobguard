import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PilotCreditNotes } from "./customer-credit-notes";

describe("CREDIT-NOTE A: the pilot Money card's credit note", () => {
  it("offers a credit note in plain words, names the invoice, and carries no practice wording, GBP codes or hashes", () => {
    const html = renderToStaticMarkup(<PilotCreditNotes jobId="11111111-1111-4111-8111-111111111111"
      invoiceId="22222222-2222-4222-8222-222222222222" invoiceNumber="OAB-3" onChanged={() => {}}/>);
    expect(html).toContain('aria-label="Credit notes for invoice OAB-3"');
    expect(html).toContain("Correct this invoice with a credit note");
    expect(html).not.toMatch(/practice|synthetic|sandbox|simulated|GBP|hash|Approve this credit note/iu);
  });
});

it("removes the refund prompt when the invoice list reports the receipt was reversed", () => {
  const panel = (customerCreditPence: number) => renderToStaticMarkup(<PilotCreditNotes jobId="11111111-1111-4111-8111-111111111111"
    invoiceId="22222222-2222-4222-8222-222222222222" invoiceNumber="OAB-3" customerCreditPence={customerCreditPence} onChanged={() => {}}/>);
  expect(panel(2000)).toContain("paid £20.00 more");
  expect(panel(0)).not.toContain("Pay it back");
});
