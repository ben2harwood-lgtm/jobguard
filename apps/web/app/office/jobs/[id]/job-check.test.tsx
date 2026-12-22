import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { heading, loadMatches, MatchesView } from "./office-matches/screen";
import { headline, OrderCheck, ResultList } from "./order-check/screen";

vi.stubGlobal("React", React);

describe("office notes that match", () => {
  it("never states a total it hasn't read", () => {
    expect(heading(0, false)).toBe("No office notes match a possible extra.");
    expect(heading(1, false)).toBe("One office note matches a possible extra.");
    expect(heading(20, true)).toBe("More than 20 office notes match a possible extra.");
  });
  it("shows no ids on the face and keeps them in the record", () => {
    const html = renderToStaticMarkup(<MatchesView jobId="j" found={{ items: [{ promptId: "PROMPT", variationId: "ENTRY", recordedAt: "2026-11-04T10:00:00Z" }], nextCursor: null }} onMore={() => {}} onRetry={() => {}}/>);
    const [face, record] = html.split("<details");
    expect(face).toContain("Office note recorded 4 November 2026");
    expect(face).not.toContain("PROMPT");
    expect(record).toContain("PROMPT");
  });
  it("tells a refusal from a failure", async () => {
    const answer = (status: number) => loadMatches("j", null, vi.fn(async () => new Response("{}", { status })) as unknown as typeof fetch);
    expect(await answer(404)).toBe("missing");
    expect(await answer(503)).toBe("problem");
  });
});

describe("are the records all there", () => {
  const result = { version: "contractor-bundle-check.v1", manifestDigest: null, report: null, reason: "ALTERED_FILE",
    sections: [{ name: "approval", state: "present" }, { name: "proof", state: "absent" }, { name: "payment", state: "not_checked" }] } as const;
  it("says each part in a sentence", () => {
    const html = renderToStaticMarkup(<ResultList result={result as never}/>);
    for (const words of ["The approval is in the pack.", "no proof in the pack.", "Not checked yet.", "has changed since it was recorded"]) expect(html).toContain(words.replace("'", "&#x27;"));
    expect(headline(result as never)).toContain("Look at this");
  });
  it("only offers the check for one chosen extra", () => {
    expect(renderToStaticMarkup(<OrderCheck jobId="j" extraId="" requestId=""/>)).not.toContain("<button");
    expect(renderToStaticMarkup(<OrderCheck jobId="j" extraId="e" requestId="r"/>)).toContain("Check now");
  });
});
