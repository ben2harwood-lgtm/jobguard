import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CustomerPackView } from "../handover/[token]/view";
import { sectionLine } from "../handover/[token]/designed";
import { youAnswered } from "../reply/[token]/designed";
import { ReplyView } from "../reply/[token]/view";
import { DesignedStages, stageName } from "../customer/stages-designed";
import { showPracticeLine } from "./switch";

Object.assign(globalThis, { React });

const pack = { status: "open" as const, version: 2, firmName: "Fictional Builders", releasedAt: "2026-12-22T09:00:00Z", expiresAt: "2027-01-05T09:00:00Z",
  content: { schema: "handover-content.v1" as const, sections: [{ key: "snags" as const, title: "Outstanding snags", lines: ["Refit the hall door stop."] }] },
  acknowledgedAt: null, newerAvailable: false };

describe("the customer's pages in the new look", () => {
  it("shows the released pack under the firm's name, with what pressing does and doesn't mean", () => {
    const html = renderToStaticMarkup(<CustomerPackView token="t" view={pack} failure={null} designed/>);
    for (const words of ["Fictional Builders", "Refit the hall door stop.", "I’ve got my pack", "It doesn’t agree any money", "Details for your records"])
      expect(html).toContain(words);
  });
  it("offers no button on a superseded or dead handover link", () => {
    expect(renderToStaticMarkup(<CustomerPackView token="t" view={{ ...pack, newerAvailable: true }} failure={null} designed/>)).not.toContain("<button");
    const dead = renderToStaticMarkup(<CustomerPackView token="" view={null} failure="refused" designed/>);
    expect(dead).toContain("This link has stopped working.");
    expect(dead).toContain("Ask your builder for a new one.");
    expect(dead).not.toContain("<button");
  });
  it("asks the question with nothing chosen beforehand", () => {
    const view = { status: "open" as const, kind: "crew_availability" as const, recipient: "crew_member" as const, question: "Can you do Wednesday?",
      options: [], allowOther: false, current: true, answer: null };
    const html = renderToStaticMarkup(<ReplyView token="t" view={view as never} failure={null} designed/>);
    expect(html).toContain("Can you do Wednesday?");
    expect(html).toContain("Yes, I can");
    expect(html).not.toContain("checked");
    expect(renderToStaticMarkup(<ReplyView token="t" view={null} failure="refused" designed/>)).not.toContain("Nothing was recorded");
  });
  it("keeps the recorded statement above the stage button, and no button once its proof changed", () => {
    const stage = { snapshot: { completionId: "c", stage: "first_fix", scopeItemId: "s", completedAt: "2026-12-21T15:00:00Z", evidenceLinkId: "l",
      evidenceId: "e", evidenceType: "photo", evidenceHash: "h", objectVersionId: "1", statement: "The recorded statement." }, hash: "x", reviewRequired: false, acknowledgement: null };
    const html = renderToStaticMarkup(<DesignedStages stages={[stage]} message="" busy={false} acknowledge={() => {}}/>);
    expect(html.indexOf("The recorded statement.")).toBeLessThan(html.indexOf("I’ve seen this"));
    expect(renderToStaticMarkup(<DesignedStages stages={[{ ...stage, reviewRequired: true }]} message="" busy={false} acknowledge={() => {}}/>)).not.toContain("<button");
    expect(renderToStaticMarkup(<DesignedStages stages={[{ ...stage, reviewRequired: true }]} message="" busy={false} acknowledge={() => {}}/>)).not.toContain("is finished.");
    expect(youAnswered("After 8.")).toBe("You answered “After 8.”");
    expect(sectionLine({ key: "certificates", title: "c", lines: ["Gas", "Still needed: Boiler. Later."] })).toBe("1 here, 1 still to come");
    expect(stageName("first_fix")).toBe("First fix");
  });
});

describe("the practice line", () => {
  const line = "Practice only. Nothing here is real.";
  const pages = (practice: boolean) => [
    renderToStaticMarkup(<CustomerPackView token="t" view={pack} failure={null} designed practice={practice}/>),
    renderToStaticMarkup(<CustomerPackView token="" view={null} failure="refused" designed practice={practice}/>),
    renderToStaticMarkup(<ReplyView token="t" view={null} failure="refused" designed practice={practice}/>),
    renderToStaticMarkup(<DesignedStages stages={[]} message="" busy={false} acknowledge={() => {}} practice={practice}/>),
  ];
  it("shows on all three pages in practice", () => {
    expect(showPracticeLine({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" })).toBe(true);
    for (const html of pages(true)) expect(html).toContain(line);
  });
  it("never shows to a pilot customer", () => {
    expect(showPracticeLine({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" })).toBe(false);
    for (const html of pages(false)) expect(html).not.toContain(line);
  });
});
