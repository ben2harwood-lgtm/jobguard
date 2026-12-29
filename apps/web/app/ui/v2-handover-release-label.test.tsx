import React from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import * as labels from "./v2-handover-release-label";
import { CustomerPack, acknowledgedLine, photoProblem, receiptOnly, releaseLine, releaseProblemText } from "./v2-handover-release-label";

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
    const row = { version: 1, recipient: "customer@jobguard-v2.invalid", releasedAt: "2026-12-02T18:10:00Z", acknowledgedAt: null, superseded: false };
    expect(releaseLine(row)).toBe("Version 1 released to customer@jobguard-v2.invalid · 2 Dec, 18:10 · acknowledgement pending");
    expect(releaseLine({ ...row, acknowledgedAt: "2026-12-03T09:05:00Z", superseded: true }))
      .toBe("Version 1 released to customer@jobguard-v2.invalid · 2 Dec, 18:10 · acknowledged 3 Dec, 09:05 · a newer version was released");
    expect(acknowledgedLine("2026-12-03T09:05:00Z")).toBe("Receipt acknowledged 3 Dec, 09:05.");
    expect(releaseProblemText("HANDOVER_SITE_NOT_COMPLETE")).toBe("Not released: press “Finished on site” on the job first.");
    expect(releaseProblemText("HANDOVER_RELEASE_STALE")).toBe("Not released: a newer version has already been released. Reload to see it.");
    expect(releaseProblemText(undefined)).toBe("Not released. Try again.");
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

describe("HO-SEND pilot wording", () => {
  const row = { version: 2, recipient: "sam@example.com", releasedAt: "2026-12-22T20:00:00Z", acknowledgedAt: null, superseded: false };
  it("says whether the one email went, and never calls an unanswered one sent", async () => {
    expect(labels.releaseLine({ ...row, emailed: "sent" })).toMatch(/^Version 2 sent to sam@example\.com · .* · emailed · acknowledgement pending$/u);
    expect(labels.releaseLine({ ...row, emailed: "claimed" })).toContain("can’t tell if the email went");
    expect(labels.emailPackResult("unknown", "x")).toContain("Try again in 10 minutes");
    expect(labels.releaseLine({ ...row, emailed: "not_confirmed" })).toContain("email not confirmed");
    expect(labels.releaseLine({ ...row, emailed: null })).toMatch(/^Version 2 released to /u);
    expect(labels.emailPackResult("sent", "sam@example.com")).toBe("Sent to sam@example.com.");
    expect(labels.emailPackResult("already_sent", "x")).toContain("Nothing more was sent");
    expect(labels.emailPackResult("not_confirmed", "x")).toContain("couldn’t confirm");
    expect(labels.emailPackProblemText("CUSTOMER_EMAIL_REQUIRED")).toContain("no customer email");
    expect(labels.emailPackProblemText("HANDOVER_SITE_NOT_COMPLETE")).toBe("Not sent: press “Finished on site” on the job first.");
    expect(labels.emailPackProblemText("HANDOVER_RECIPIENT_CHANGED")).toBe("Not sent: your customer’s email changed since you checked it. Press the button again to see the new address.");
  });
  it("a real pilot customer is never told the pack is practice", async () => {
    const { packIntro } = labels;
    expect(packIntro(true)).not.toMatch(/practice|nothing real/iu);
    expect(packIntro(false)).toMatch(/^Practice job/u);
  });
});
