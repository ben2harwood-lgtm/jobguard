import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.stubGlobal("React", React);
import { blankDraft, draftOf, type Rate } from "./prices-form";
import { RateConflict } from "./prices-screen";

const saved: Rate = {
  rateId: "44444444-4444-4444-8444-444444444444", revision: 2, kind: "item", name: "Double socket",
  trade: "Electrics", unit: "each", pencePerUnit: 7200, markupBasisPoints: 0, retired: false, recordedAt: "2026-12-01T10:00:00.000Z",
};
const noop = () => {};

describe("PB-01 RateConflict field-level comparison", () => {
  it("shows kind, trade and every differing field before Keep my changes", () => {
    const draft = { ...blankDraft, rateId: saved.rateId, revision: 1, kind: "material" as const, trade: "Plumbing" as const,
      name: "White double socket", unit: "box", price: "75", markup: "20" };
    const html = renderToStaticMarkup(<RateConflict draft={draft} latest={saved} onKeepMine={noop} onUseSaved={noop} onDiscard={noop}/>);
    expect(html).toContain("Saved by someone else: Double socket (Fitted item, Electrics), £72.00 each.");
    expect(html).toContain("data-testid=\"rate-conflict-fields\"");
    expect(html).toContain("<strong>Kind:</strong> saved Fitted item; yours Material");
    expect(html).toContain("<strong>Trade:</strong> saved Electrics; yours Plumbing");
    expect(html).toContain("<strong>Name:</strong> saved Double socket; yours White double socket");
    expect(html).toContain("<strong>Priced by:</strong> saved each; yours box");
    expect(html).toContain("<strong>Price / cost:</strong> saved £72.00; yours £75.00");
    expect(html).toContain("<strong>Markup:</strong> saved None; yours 20%");
    expect(html.indexOf("rate-conflict-fields")).toBeLessThan(html.indexOf("Keep my changes"));
    expect(html).toContain("Use the saved price");
  });

  it("says when the builder's changes match the saved price", () => {
    const html = renderToStaticMarkup(<RateConflict draft={draftOf(saved)} latest={saved} onKeepMine={noop} onUseSaved={noop} onDiscard={noop}/>);
    expect(html).toContain("data-testid=\"rate-conflict-same\"");
    expect(html).toContain("Your changes match the saved price.");
    expect(html).not.toContain("rate-conflict-fields");
  });

  it("offers only Discard my changes when someone else stopped using the price", () => {
    const html = renderToStaticMarkup(<RateConflict draft={draftOf(saved)} latest={null} onKeepMine={noop} onUseSaved={noop} onDiscard={noop}/>);
    expect(html).toContain("Someone else stopped using this price");
    expect(html).toContain("Discard my changes");
    expect(html).not.toContain("Keep my changes");
  });
});
