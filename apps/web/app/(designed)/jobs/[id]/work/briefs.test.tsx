import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { keepNewer, readSequence, TradeBrief } from "./briefs";

const brief = (trade: string, version: number, current = true) => ({ trade, version, current, commandId: `c-${trade}-${version}`,
  actorMembershipId: "m", recordedAt: new Date("2026-12-01T10:00:00Z"), content: null });

it("marks only the brief task that needs review after an approved variation", ({ onTestFinished }) => {
  vi.stubGlobal("React", React);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const task = { position: 1, scopeItemId: "wall", taskKey: "tile", title: "Tile wall",
    scope: { quantity: null, unit: null }, durationMinutes: 60, visit: null, owner: null, proofNeeded: [] };
  const markup = renderToStaticMarkup(<TradeBrief path="/briefs" trade="tiler" planned saved={() => {}}
    brief={{ ...brief("tiler", 2), content: {
      version: "v2-crew-brief.v4", trade: "tiler", quoteRevisionId: "quote", accessWindow: "Weekdays 08:30 to 16:00",
      tasks: [task, { ...task, position: 2, scopeItemId: "floor", title: "Tile floor", needsReview: true }],
      photos: [], proofNeeded: [],
    } }}/>);
  const items = markup.match(/<li>.*?<\/li>/gu);
  expect(items).toHaveLength(2);
  expect(items?.[0]).not.toContain("Review previous edits");
  expect(items?.[1]).toContain("Review previous edits");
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
