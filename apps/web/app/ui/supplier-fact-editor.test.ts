import { afterEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FORWARDED_FILE_COPY, forwardedFileHref, SupplierFactEditor } from "./supplier-fact-editor";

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
    // Outside review (V7): the file is downloaded from this document's own editor, not found again in the mail tray.
    expect(html).toContain(FORWARDED_FILE_COPY);
    expect(html).not.toContain("10 x 25.00");
    expect(html).toContain("Entered by you");
    expect(button(html)).toContain("disabled");
  });
  it("outside review (V7): two forwarded documents on one job each download their own file and have their own anchor", () => {
    const first = render({ ...forwarded, document_id: "19000000-0000-4000-8000-00000000000a" });
    const second = render({ ...forwarded, document_id: "19000000-0000-4000-8000-00000000000b" });
    for (const [html, id, other] of [[first, "a", "b"], [second, "b", "a"]] as const) {
      expect(html).toContain(`id="supplier-document-19000000-0000-4000-8000-00000000000${id}"`);
      expect(html).toContain(`href="${forwardedFileHref(`19000000-0000-4000-8000-00000000000${id}`)}" download="">Download this file</a>`);
      expect(html).not.toContain(`19000000-0000-4000-8000-00000000000${other}`);
    }
    expect(forwardedFileHref("a b")).toBe("/api/v2/inbound-mail?document=a%20b");
    // A document read from its own text has no forwarded-file download.
    expect(render({ ...proposal, confirmed: null })).not.toContain("Download this file");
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
