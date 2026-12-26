import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { possibleExtraDetailV1 } from "../../../../ui/possible-extras";
import { jobLine, OfficeExtraDetail } from "./screen";

vi.stubGlobal("React", React);
const id = "00000000-0000-4000-8000-000000000001";
const detail = possibleExtraDetailV1.parse({ id, jobId: id, promptHash: "a".repeat(64), rule: "c", ruleVersion: "visit.v1", surfacedAt: "2026-12-21T12:00:00Z", resolution: null, reason: null, variationId: null,
  citations: [{ kind: "site_visit", sourceId: id, sha256: "b".repeat(64), evidenceId: null, objectVersion: null, locator: {} }] });
const render = (props: Partial<React.ComponentProps<typeof OfficeExtraDetail>> = {}) => renderToStaticMarkup(
  <OfficeExtraDetail detail={detail} choices={[]} busy={false} ambiguous={false} resolve={() => {}} {...props}/>);

describe("one possible extra in the office", () => {
  it("offers two equal answers, says what confirming does not do, and keeps the codes folded away", () => {
    const html = render();
    expect(html).toContain("A visit longer than planned");
    expect(html.match(/aria-pressed="false"/gu)).toHaveLength(2);
    expect(html).toContain("It doesn’t approve the work.");
    expect(html).not.toContain("Yes, record it as an extra");
  });
  it("puts the saved words on the face, and says what is missing when the source saved none", () => {
    expect(render()).toContain("The visit times aren’t shown here yet.");
    expect(render()).not.toContain("null");
    const tagged = render({ detail: { ...detail, rule: "a", citations: [{ ...detail.citations[0]!, kind: "observation", locator: { kind: "photo_tag", tag: "new vent" } }] } });
    expect(tagged).toContain("Photo tagged");
    expect(tagged).toContain("new vent");
    expect(tagged).not.toContain("aren’t shown here yet");
  });
  it("names the job from the register, or from an extra on it, or not at all", async () => {
    const answers = (orders: number, extras: unknown[]) => (async (url: string) => url.includes("work-order-imports")
      ? new Response(JSON.stringify({ orders: orders === 200 ? [{ id: "o", jobId: id, reference: "WO-7", clientName: "Northside Homes" }] : [] }), { status: orders })
      : new Response(JSON.stringify({ extras }), { status: 200 })) as unknown as typeof fetch;
    expect(await jobLine(id, answers(200, []))).toBe("Order WO-7 for Northside Homes");
    expect(await jobLine(id, answers(403, [{ jobId: id, orderReference: "WO-9" }]))).toBe("Order WO-9");
    expect(await jobLine(id, answers(403, []))).toBeNull();
  });
  it("holds confirming until the work is chosen, and still lets it be refused", () => {
    expect(render({ start: "yes" })).toContain("This can’t be confirmed yet");
    expect(render({ start: "yes" })).not.toContain("Yes, record it as an extra");
    expect(render({ start: "no" })).toContain("Why not?");
  });
  it("shows the recorded outcome and no buttons once answered, and no answers while the outcome is unknown", () => {
    const html = render({ detail: { ...detail, resolution: "dismissed", reason: "Already on the order" } });
    expect(html).toContain("Recorded as not an extra. Why: Already on the order");
    expect(html).not.toContain("<button");
    expect(renderToStaticMarkup(<OfficeExtraDetail detail={detail} choices={[]} busy={false} ambiguous={false}/>)).not.toContain("<button");
  });
});
