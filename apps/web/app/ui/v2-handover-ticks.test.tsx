import { describe, expect, it } from "vitest";
import type { HandoverChoice, HandoverSources } from "@jobguard/api/workspace";
import { toggleHandoverSection } from "./v2-handover";

const sources = { quoteRevisionId: "q", lines: [{ id: "l1" }, { id: "l2" }], variations: [{ variationId: "v1" }], photos: [{ id: "p1" }],
  snags: [{ id: "s1" }], contact: null } as unknown as HandoverSources;
const blank: HandoverChoice = { sections: ["contacts"], lineIds: [], variationIds: [], photoIds: [], snagIds: [], certificates: [] };

describe("F-13 a handover section header ticks its items", () => {
  it.each([["done", "lineIds", ["l1", "l2"]], ["changes", "variationIds", ["v1"]], ["photos", "photoIds", ["p1"]], ["snags", "snagIds", ["s1"]]] as const)(
    "%s ticks all of its items and unticking clears them", (key, field, ids) => {
      const on = toggleHandoverSection(blank, sources, key, true);
      expect(on.sections).toEqual(["contacts", key]);
      expect(on[field]).toEqual(ids);
      const off = toggleHandoverSection(on, sources, key, false);
      expect(off).toEqual(blank);
    });
  it("leaves other sections' choices alone", () => {
    const chosen = { ...blank, sections: ["done" as const], lineIds: ["l2"] };
    expect(toggleHandoverSection(chosen, sources, "certificates", true).lineIds).toEqual(["l2"]);
    expect(toggleHandoverSection(chosen, sources, "snags", true).lineIds).toEqual(["l2"]);
  });
});
