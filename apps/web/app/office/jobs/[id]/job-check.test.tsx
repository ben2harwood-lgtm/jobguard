import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { day, heading, loadMatches, MatchesView } from "./office-matches/screen";
import { headline, latestRequest, OrderCheck, ResultList, WhichExtra } from "./order-check/screen";

vi.stubGlobal("React", React);

describe("office notes that match", () => {
  it("never states a total it hasn't read", () => {
    expect(heading(0, false)).toBe("No office notes match.");
    expect(heading(1, false)).toBe("One office note matches a possible extra.");
    expect(heading(20, true)).toBe("More than 20 office notes match a possible extra.");
  });
  it("shows no ids on the face and keeps them in the record", () => {
    const html = renderToStaticMarkup(<MatchesView jobId="j" found={{ items: [{ promptId: "PROMPT", variationId: "ENTRY", recordedAt: "2026-11-04T10:00:00Z" }], nextCursor: null }} onMore={() => {}} onRetry={() => {}}/>);
    const [face, record] = html.split("<details");
    expect(face).toContain("Office note, 4 November");
    expect(face).not.toContain("PROMPT");
    expect(record).toContain("PROMPT");
  });
  it("adds the year only when it isn't this year, in UK time", () => {
    const now = new Date("2026-12-22T12:00:00Z");
    expect(day("2026-07-04T23:30:00Z", now)).toBe("5 July");
    expect(day("2025-11-04T10:00:00Z", now)).toBe("4 November 2025");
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
    for (const words of ["The approval is in the pack.", "No proof yet. The site team adds this.", "Not checked yet.", "has changed since it was recorded"]) expect(html).toContain(words);
    expect(html.indexOf("Proof of the work")).toBeLessThan(html.indexOf("Approval"));
    expect(headline(result as never)).toContain("Look at this");
  });
  it("counts what's missing, and says everything is in when it is", () => {
    const pack = (states: string[]) => ({ reason: null, report: { content: "intact" }, sections: states.map((state, i) => ({ name: `s${i}`, state })) }) as never;
    expect(headline(pack(["present", "absent"]))).toBe("One thing missing from the pack.");
    expect(headline(pack(["absent", "absent"]))).toBe("2 things missing from the pack.");
    expect(headline(pack(["present", "present"]))).toBe("All 2 parts are in the pack.");
    expect(renderToStaticMarkup(<ResultList result={{ reason: null, report: null, manifestDigest: null, sections: [] } as never}/>)).toContain("Outside time stamp");
  });
  it("lists the extras by name and takes the newest request", async () => {
    expect(renderToStaticMarkup(<WhichExtra extras={[{ extraId: "e", description: "Rotten sill", orderReference: "WO-1" }]} onChoose={() => {}}/>)).toContain("Rotten sill");
    const read = vi.fn(async () => Response.json({ requests: [{ requestId: "old", requestRevision: 1 }, { requestId: "new", requestRevision: 2 }] })) as unknown as typeof fetch;
    expect(await latestRequest("j", "e", read)).toBe("new");
    expect(await latestRequest("j", "e", vi.fn(async () => Response.json({ requests: [] })) as unknown as typeof fetch)).toBeNull();
  });
  it("only offers the check for one chosen extra", () => {
    expect(renderToStaticMarkup(<OrderCheck jobId="j" extraId="" requestId=""/>)).not.toContain("<button");
    expect(renderToStaticMarkup(<OrderCheck jobId="j" extraId="e" requestId="r"/>)).toContain("Check now");
  });
});
