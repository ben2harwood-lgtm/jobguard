import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { CustomerPack, acknowledgedLine, receiptOnly, releaseLine, releaseProblemText } from "./v2-handover-release-label";

const content = { schema: "handover-content.v1" as const, sections: [{ key: "snags" as const, title: "Outstanding snags", lines: ["Refit the hall door stop."] }] };
describe("V2-G3 handover release wording", () => {
  it("renders the customer's pack with the receipt-only text, and the newer-version note only when there is one", () => {
    const html = renderToStaticMarkup(<CustomerPack firmName="Fictional Builders" version={1} content={content} newer={false}/>);
    expect(html).toContain("From Fictional Builders · version 1");
    expect(html).toContain("Refit the hall door stop.");
    expect(html).toContain(receiptOnly);
    expect(html).not.toContain("Newer version available");
    expect(renderToStaticMarkup(<CustomerPack firmName="F" version={1} content={content} newer/>)).toContain("Newer version available");
  });
  it("HO-01 renders only selected photos, by position in this release, with their saved captions", () => {
    const photos = [{ id: "private-id", sha256: "private-hash" }, { id: "second-id", sha256: "second-hash" }];
    const html = renderToStaticMarkup(<CustomerPack firmName="F" version={1} newer token="release-token"
      content={{ schema: "handover-content.v1", sections: [
        { key: "photos", title: "Photos", lines: ["Site photo 1 · 2 Dec", "Site photo 2 · 3 Dec"], photos },
        { key: "snags", title: "Snags", lines: ["Check door"] },
      ] }}/>);
    expect(html.match(/<img /gu)).toHaveLength(2);
    expect(html).toContain('src="/handover/release-token/photos/1"');
    expect(html).toContain('src="/handover/release-token/photos/2"');
    expect(html).toContain("Site photo 1 · 2 Dec");
    expect(html).toContain("Site photo 2 · 3 Dec");
    expect(html).not.toMatch(/private-id|private-hash|second-id|second-hash|https?:/u);
  });
  it("labels releases, receipts and refusals", () => {
    const row = { version: 1, recipient: "customer@jobguard-v2.invalid", releasedAt: "2026-12-02T18:10:00Z", acknowledgedAt: null, superseded: false };
    expect(releaseLine(row)).toBe("Version 1 released to customer@jobguard-v2.invalid · 2 Dec, 18:10 · acknowledgement pending");
    expect(releaseLine({ ...row, acknowledgedAt: "2026-12-03T09:05:00Z", superseded: true }))
      .toBe("Version 1 released to customer@jobguard-v2.invalid · 2 Dec, 18:10 · acknowledged 3 Dec, 09:05 · a newer version was released");
    expect(acknowledgedLine("2026-12-03T09:05:00Z")).toBe("Receipt acknowledged 3 Dec, 09:05.");
    expect(releaseProblemText("HANDOVER_SITE_NOT_COMPLETE")).toBe("Not released: press “Finished on site” on the job first.");
    expect(releaseProblemText("HANDOVER_RELEASE_STALE")).toBe("Not released: a newer version has already been released. Reload to see it.");
    expect(releaseProblemText(undefined)).toBe("Not released. Try again.");
  });
});
