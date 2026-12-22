import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { possibleExtraDetailV1 } from "../../../../ui/possible-extras";
import { OfficeExtraDetail } from "./screen";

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
    expect(html).toContain("<details");
    expect(html).not.toContain("<details open");
    expect(html).not.toContain("Yes, record it as an extra");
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
