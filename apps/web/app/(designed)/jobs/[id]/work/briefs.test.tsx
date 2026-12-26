import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BriefLanguage } from "./brief-language";
import { keepNewer, readSequence } from "./briefs";

const brief = (trade: string, version: number, current = true) => ({ trade, version, current, commandId: `c-${trade}-${version}`,
  actorMembershipId: "m", recordedAt: new Date("2026-12-01T10:00:00Z"), content: null });

it("keeps the English brief and plain task times when a stale brief loses its language picker", () => {
  vi.stubGlobal("React", React);
  try {
    const render = (current: boolean) => renderToStaticMarkup(<BriefLanguage path="/translation"
      brief={{ ...brief("tiler", 1, current), content: {
        version: "v2-crew-brief.v4", trade: "tiler", quoteRevisionId: "quote", accessWindow: "Mornings",
        photos: [], proofNeeded: [], tasks: [{ position: 1, scopeItemId: "item", taskKey: "tile", title: "Lay tiles",
          scope: { quantity: "6", unit: "m2" }, durationMinutes: 240, visit: null, owner: null, proofNeeded: [] }],
      } }}/>);
    const current = render(true), stale = render(false);
    expect(current).toContain("Polish");
    expect(stale).not.toContain("<select");
    for (const html of [current, stale]) {
      expect(html).toContain("Lay tiles");
      expect(html).toContain("6 m2");
      expect(html).toContain("Half a day");
    }
  } finally { vi.unstubAllGlobals(); }
});

describe("V2-D5B-B Briefs refresh ordering", () => {
  it("a delayed refresh does not put an older brief back over a newer saved one", () => {
    const shown = { trades: ["plumber", "tiler"], briefs: [brief("plumber", 2), brief("tiler", 1)] };
    const delayed = { trades: ["plumber", "tiler"], briefs: [brief("plumber", 1), brief("tiler", 1, false)] };
    const merged = keepNewer(shown, delayed);
    expect(merged.briefs.find(row => row.trade === "plumber")?.version).toBe(2);
    expect(merged.briefs.find(row => row.trade === "tiler")?.current).toBe(false);
  });
  it("keeps a first brief saved after the refresh started, and takes the refresh's trades", () => {
    const shown = { trades: ["plumber"], briefs: [brief("plumber", 1)] };
    const merged = keepNewer(shown, { trades: ["plumber", "tiler"], briefs: [] });
    expect(merged.trades).toEqual(["plumber", "tiler"]);
    expect(merged.briefs.map(row => row.version)).toEqual([1]);
  });
  it("uses the response as it is when nothing is shown yet", () => {
    const next = { trades: [], briefs: [], code: "QUOTE_NOT_ACCEPTED" as const };
    expect(keepNewer(undefined, next)).toBe(next);
  });
});

describe("V2-D5B-B Briefs read sequence", () => {
  it("only the newest of overlapping reads may land, whatever order they return in", () => {
    const ticket = readSequence();
    const initial = ticket(), firstRefresh = ticket(), secondRefresh = ticket();
    expect([initial(), firstRefresh(), secondRefresh()]).toEqual([false, false, true]);
    const later = ticket();
    expect([secondRefresh(), later()]).toEqual([false, true]);
  });
});
