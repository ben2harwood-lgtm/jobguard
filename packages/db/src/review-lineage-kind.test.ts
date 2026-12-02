import { describe, expect, it } from "vitest";
import { lineageKind } from "./review-repository.js";

// RT-FIX-24 repair 5 (desktop review 7292559086 P1-3): confirm records the operation the review saved.
describe("scope lineage edge kind", () => {
  it("a one-parent row whose parent was merged into it is a merge (a one-row room price)", () => expect(lineageKind("merged", 1)).toBe("merge"));
  it("a part of a split is a split", () => expect(lineageKind("split", 1)).toBe("split"));
  it("a row made from two merged rows is a merge", () => expect(lineageKind("merged", 2)).toBe("merge"));
  it("a parent the review doesn't hold falls back to the parent count", () => {
    expect(lineageKind(undefined, 1)).toBe("split");
    expect(lineageKind(undefined, 2)).toBe("merge");
  });
});
