import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { CustomerPack, acknowledgedLine, earlierContact, linkStoppable, photoProblem, receiptOnly, releaseLine, releaseProblemText, stopProblemText } from "./v2-handover-release-label";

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
  it("labels releases, receipts and refusals", () => {
    const row = { version: 1, recipient: "customer@jobguard-v2.invalid", releasedAt: "2026-12-02T18:10:00Z", acknowledgedAt: null, superseded: false,
      stoppedAt: null, recipientCurrent: true };
    expect(releaseLine(row)).toBe("Version 1 released to customer@jobguard-v2.invalid · 2 Dec, 18:10 · acknowledgement pending");
    expect(releaseLine({ ...row, acknowledgedAt: "2026-12-03T09:05:00Z", superseded: true }))
      .toBe("Version 1 released to customer@jobguard-v2.invalid · 2 Dec, 18:10 · acknowledged 3 Dec, 09:05 · a newer version was released");
    expect(acknowledgedLine("2026-12-03T09:05:00Z")).toBe("Receipt acknowledged 3 Dec, 09:05.");
    expect(releaseProblemText("HANDOVER_SITE_NOT_COMPLETE")).toBe("Not released: press “Finished on site” on the job first.");
    expect(releaseProblemText("HANDOVER_RELEASE_STALE")).toBe("Not released: a newer version has already been released. Reload to see it.");
    expect(releaseProblemText(undefined)).toBe("Not released. Try again.");
  });
  it("V2-G4 labels a stopped link and a link sent to an earlier customer contact, and offers stop only on a live link", () => {
    const row = { version: 1, recipient: "customer@jobguard-v2.invalid", releasedAt: "2026-12-02T18:10:00Z", acknowledgedAt: null, superseded: false,
      stoppedAt: null, recipientCurrent: true, expiresAt: "2027-01-01T00:00:00Z" };
    const now = Date.parse("2026-12-04T00:00:00Z");
    expect(releaseLine({ ...row, stoppedAt: "2026-12-03T10:00:00Z" }))
      .toBe("Version 1 released to customer@jobguard-v2.invalid · 2 Dec, 18:10 · acknowledgement pending · link stopped 3 Dec, 10:00");
    expect(releaseLine({ ...row, recipientCurrent: false })).toContain(earlierContact);
    expect(releaseLine({ ...row, recipientCurrent: false, stoppedAt: "2026-12-03T10:00:00Z" })).not.toContain(earlierContact);
    expect(linkStoppable(row, now)).toBe(true);
    expect([linkStoppable({ ...row, stoppedAt: "2026-12-03T10:00:00Z" }, now), linkStoppable({ ...row, recipientCurrent: false }, now),
      linkStoppable({ ...row, expiresAt: "2026-12-03T00:00:00Z" }, now)]).toEqual([false, false, false]);
    expect(stopProblemText("HANDOVER_LINK_ALREADY_STOPPED")).toBe("This link was already stopped.");
    expect(stopProblemText("HANDOVER_RELEASE_INVALID_COMMAND")).toBe("Not stopped: add a reason of up to 200 characters.");
    expect(stopProblemText(undefined)).toBe("Not stopped. Try again.");
  });
  it("HO-PHOTOS: draws each listed photo beside its own line, only in the Photos section and only when the page gives a photo", () => {
    const sha = "a".repeat(64), id = "00000000-0000-4000-8000-000000000005";
    const withPhotos = { schema: "handover-content.v1" as const, sections: [
      { key: "photos" as const, title: "Photos", lines: ["Site photo 1 · 1 Dec"], photos: [{ id, sha256: sha }] },
      { key: "done" as const, title: "Work done", lines: ["Tiled the splashback"] }] };
    const seen: string[] = [];
    const html = renderToStaticMarkup(<CustomerPack firmName="F" version={1} content={withPhotos} newer={false}
      photo={(ref, line) => { seen.push(`${ref.id}:${ref.sha256}:${line}`); return <img alt={line} src="blob:x"/>; }}/>);
    expect(seen).toEqual([`${id}:${sha}:Site photo 1 · 1 Dec`]);
    expect(html).toContain('<figure style="margin:0 0 12px"><img alt="Site photo 1 · 1 Dec" src="blob:x"/><figcaption>Site photo 1 · 1 Dec</figcaption></figure>');
    expect(html).toContain("<p>Tiled the splashback</p>");
    // Without a photo drawer (the builder's preview), the lines stay text exactly as before.
    expect(renderToStaticMarkup(<CustomerPack firmName="F" version={1} content={withPhotos} newer={false}/>)).toContain("<p>Site photo 1 · 1 Dec</p>");
    expect(photoProblem).toBe("This photo could not load. Reload the page to try again.");
  });
});
