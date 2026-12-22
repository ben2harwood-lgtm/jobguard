import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PilotInvoiceFacts } from "./pilot-invoice-facts";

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
});
