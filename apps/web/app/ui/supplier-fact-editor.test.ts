import { afterEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SupplierFactEditor } from "./supplier-fact-editor";

afterEach(() => { vi.unstubAllGlobals(); });

const proposal = { document_id: "doc", document_type: "invoice" as const, quantity_decimal: "10.000000", unit_price_pence: 2500, net_pence: 25000,
  source_page: 1, span_start: 0, span_end: 10, source_region: "line-1", source_hash: "hash", version_id: "version", source_text: "10 x 25.00", issues: [] };
const render = (fact: Parameters<typeof SupplierFactEditor>[0]["fact"]) => {
  // Vitest preserves the project's classic JSX transform; Next supplies its own runtime.
  vi.stubGlobal("React", React);
  return renderToStaticMarkup(createElement(SupplierFactEditor, { jobId: "render-only", fact }));
};

describe("SupplierFactEditor confirmed facts", () => {
  // The workspace read builds `confirmed` with row_to_json, which emits numeric(20,6) and bigint as JSON numbers.
  it("renders a confirmed revision whose numeric columns arrive as JSON numbers", () => {
    const html = render({ ...proposal, confirmed: { revision: 1, quantity_decimal: 10, unit_price_pence: 2500, net_pence: 25000, origin: "source" } });
    expect(html).toContain('data-testid="supplier-line-quantity">10<');
    expect(html).toContain("£25.00");
    expect(html).toContain("£250.00");
    expect(html).toContain("Confirmed revision 1");
  });
  it("keeps exact decimal digits from a string quantity", () => {
    const html = render({ ...proposal, quantity_decimal: "10.500000", net_pence: 26250, confirmed: null });
    expect(html).toContain('data-testid="supplier-line-quantity">10.5<');
  });
});

describe("SupplierFactEditor forwarded files", () => {
  const forwarded = { ...proposal, quantity_decimal: null, unit_price_pence: null, net_pence: null, source_region: "Whole forwarded file",
    issues: ["Forwarded file: type the figures from the file"], confirmed: null };
  const button = (html: string) => /<button[^>]*>Confirm supplier document<\/button>/u.exec(html)![0];
  it("asks for the figures and waits for them, without the check-the-source block", () => {
    const html = render(forwarded);
    expect(html).toContain("Forwarded file. Download it from the mail tray");
    expect(html).not.toContain("10 x 25.00");
    expect(html).toContain("Entered by you");
    expect(button(html)).toContain("disabled");
  });
  it("can confirm once typed figures add up", () => {
    const html = render({ ...forwarded, confirmed: { revision: 1, quantity_decimal: 2, unit_price_pence: 4500, net_pence: 9000, origin: "entered_by_you" } });
    expect(html).not.toContain("Check the source before confirming");
    expect(button(html)).not.toContain("disabled");
  });
  it("still blocks on any other issue, even on a forwarded file", () => {
    const html = render({ ...forwarded, issues: ["Forwarded file: type the figures from the file", "Totals disagree"],
      confirmed: { revision: 1, quantity_decimal: 2, unit_price_pence: 4500, net_pence: 9000, origin: "entered_by_you" } });
    expect(html).toContain("Check the source before confirming");
    expect(button(html)).toContain("disabled");
  });
});
