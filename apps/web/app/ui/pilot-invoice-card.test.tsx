import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PilotInvoiceDownload, PilotInvoiceFacts } from "./pilot-invoice-facts";

describe("PILOT-INVOICE: the Money card's invoice facts in the pilot", () => {
  it("says who the invoice is to and that the builder sends it; no practice wording", () => {
    const html = renderToStaticMarkup(<PilotInvoiceFacts number="GLE-4" issuedOn="2027-01-20" billTo={{ name: "Mr Green", email: "green@example.test" }}/>);
    expect(html).toContain("Final invoice GLE-4");
    expect(html).toContain("issued 20/01/2027");
    expect(html).toContain("To Mr Green (green@example.test)");
    expect(html).toContain("Not sent by Complete Works. Download the PDF and send it to your customer.");
    expect(html).not.toMatch(/simulated|synthetic|practice|example\.invalid|fictional/iu);
    expect(renderToStaticMarkup(<PilotInvoiceFacts number="GLE-3" kind="deposit"/>)).toContain("Deposit invoice GLE-3");
  });
  it("outside review: an invoice issued before copies were kept still shows, says plainly there's no PDF here and offers no download", () => {
    const html = renderToStaticMarkup(<><PilotInvoiceFacts number="GLE-3" copy={false}/><PilotInvoiceDownload href="/x" number="GLE-3" copy={false}/></>);
    expect(html).toContain("Invoice GLE-3");
    expect(html).not.toContain("Final invoice");
    expect(html).toContain("This invoice was issued before Complete Works kept a copy of each invoice, so there&#x27;s no PDF of it here.");
    expect(html).not.toContain("Download");
    expect(renderToStaticMarkup(<PilotInvoiceDownload href="/x" number="GLE-4"/>)).toContain("Download invoice PDF");
  });
});
