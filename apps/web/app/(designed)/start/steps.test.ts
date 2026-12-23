import { describe, expect, it } from "vitest";
import { gettingStartedSteps, stepsLeft } from "./steps";

const none = { ok: false } as const;
describe("V2-DF-17 getting-started steps", () => {
  it("marks every step missing on a new firm, and says what each unlocks", () => {
    const steps = gettingStartedSteps({ profile: { ok: true, value: null, canEdit: true }, rates: { ok: true, value: [], canEdit: true }, crew: { ok: true, value: [], canEdit: true } });
    expect(steps.map(step => [step.key, step.state, step.href])).toEqual([["firm", "missing", "/firm-details"], ["prices", "missing", "/prices"], ["crew", "missing", "/crew"]]);
    expect(steps.every(step => step.unlocks.length > 10)).toBe(true);
    expect(stepsLeft(steps)).toBe(3);
  });
  it("counts what is set up", () => {
    const steps = gettingStartedSteps({ profile: { ok: true, value: { tradingName: "Harbour Build", addressLines: ["1 Quay Road"] }, canEdit: true },
      rates: { ok: true, value: [{ kind: "labour" }, { kind: "material" }, { kind: "material" }, { kind: "item" }], canEdit: true },
      crew: { ok: true, value: [{ crewId: "a" }], canEdit: true } });
    expect(steps.map(step => step.state)).toEqual(["done", "done", "done"]);
    expect(steps[0]!.detail).toBe("Saved as Harbour Build.");
    expect(steps[1]!.detail).toBe("4 prices saved: 1 labour rate, 2 materials, 1 other item.");
    expect(steps[2]!.detail).toBe("1 person added.");
    expect(stepsLeft(steps)).toBe(0);
  });
  it("a firm name with no address is done but says so", () => {
    const [firm] = gettingStartedSteps({ profile: { ok: true, value: { tradingName: "Harbour Build", addressLines: [] }, canEdit: true }, rates: none, crew: none });
    expect(firm!.detail).toBe("Saved as Harbour Build, with no address yet.");
  });
  it("a source that could not be read is not checked, never missing", () => {
    const steps = gettingStartedSteps({ profile: none, rates: none, crew: none });
    expect(steps.map(step => step.state)).toEqual(["unknown", "unknown", "unknown"]);
    expect(stepsLeft(steps)).toBe(0);
  });
  it("CW-46 pilot: the crew step waits for the crew pages, links nowhere and isn't counted as to do", () => {
    const open = { ok: true as const, value: [], canEdit: true };
    const steps = gettingStartedSteps({ profile: { ok: true, value: null, canEdit: true }, rates: open, crew: open, crewOpen: false });
    expect(steps.map(step => [step.key, step.state, step.href])).toEqual([["firm", "missing", "/firm-details"], ["prices", "missing", "/prices"], ["crew", "later", null]]);
    expect(steps[2]!.detail).toBe("Adding your crew comes with the crew pages. There's nothing to do here yet.");
    expect(stepsLeft(steps)).toBe(2);
  });
});
