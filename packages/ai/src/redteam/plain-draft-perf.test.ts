import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { CaptureFixtureError, parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

describe("RT-FIX-14 plain draft CPU budget (RT-06)", () => {
  it.each([
    ["commas", ","],
    ["work items", "fit door, "],
    ["sentence ends", ". "],
    ["correction-like words", "make that, "],
  ])("parses 50,000 characters of %s in under 500 ms", (_label, unit) => {
    const text = unit.repeat(Math.ceil(50_000 / unit.length)).slice(0, 50_000);
    parseCaptureFixture("warmup", "Fit door £200");
    const start = performance.now();
    let error: unknown;
    try { parseCaptureFixture("s", text); } catch (caught) { error = caught; }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(500);
    // Work exceeds the 100-line limit; the truncated final "make" is also rejected by existing guards.
    if (unit === "fit door, " || unit === "make that, ") {
      expect(error).toBeInstanceOf(CaptureFixtureError);
      expect((error as CaptureFixtureError).code).toBe("FIXTURE_STRUCTURE_REQUIRED");
    } else expect(error).toBeUndefined();
  }, 20_000);

  it.each([
    ["numeric prices", "Fit door £200, "],
    ["spoken prices", "fit door two hundred pounds, "],
    ["correction prices", "make that £300, "],
  ])("keeps both readers under 500 ms for 50,000 characters of %s", (_label, unit) => {
    const text = unit.repeat(Math.ceil(50_000 / unit.length)).slice(0, 50_000);
    for (const read of [parseCaptureFixture, readSpokenJob]) {
      read("warmup", "Fit door £200");
      const start = performance.now();
      read("s", text);
      expect(performance.now() - start, read.name).toBeLessThan(500);
    }
  }, 20_000);

  it("keeps the full 100-character call-it correction with its source item", () => {
    const text = `Fit door £200, call it ${"x".repeat(99)} instead, paint wall £300`;
    const result = parseCaptureFixture("s", text);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]!.unitPricePence.value).toBeNull();
    expect(result.questions.some(item => item.question.value.includes("spoken correction"))).toBe(true);
  });

  it("keeps whole-text amount recognition within the CPU budget through a long correction", () => {
    const head = "Fit door £200, actually ";
    const text = head + "x".repeat(50_000 - head.length);
    const start = performance.now();
    const result = parseCaptureFixture("s", text);
    expect(performance.now() - start).toBeLessThan(500);
    expect(result.lines[0]!.unitPricePence.value).toBeNull();
    expect(result.questions.some(item => item.question.value.includes("spoken correction"))).toBe(true);
  }, 20_000);
});
