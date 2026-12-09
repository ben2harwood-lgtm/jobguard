import { performance } from "node:perf_hooks";
import { cpuUsage } from "node:process";
import { describe, expect, it } from "vitest";
import { CaptureFixtureError, parseCaptureFixture } from "../capture-fixture-parser.js";
import { readSpokenJob } from "../context-reader.js";

// CPU growth excludes time descheduled by other tests; median wall time remains an absolute backstop.
function elapsedTime(read: (sourceId: string, text: string) => unknown, text: string, expectsError: boolean) {
  let error: unknown;
  const cpuStart = cpuUsage();
  const start = performance.now();
  try { read("s", text); } catch (caught) { error = caught; }
  const wallMs = performance.now() - start;
  const cpu = cpuUsage(cpuStart);
  // Check outcomes outside the timed region, including the shared draft's existing structure guards.
  if (expectsError) {
    expect(error).toBeInstanceOf(CaptureFixtureError);
    expect((error as CaptureFixtureError).code).toBe("FIXTURE_STRUCTURE_REQUIRED");
  } else expect(error).toBeUndefined();
  return { cpuMs: (cpu.user + cpu.system) / 1_000, wallMs };
}

describe("RT-FIX-14 plain draft linear growth (RT-06)", () => {
  it.each([
    ["commas", ","],
    ["work items", "fit door, "],
    ["sentence ends", ". "],
    ["correction-like words", "make that, "],
    ["numeric prices", "Fit door £200, "],
    ["spoken prices", "fit door two hundred pounds, "],
    ["correction prices", "make that £300, "],
  ])("keeps 50k/5k growth below 25 for both readers: %s", (label, unit) => {
    const text = (length: number) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
    // Collect and print both readers before asserting budgets, so a failure retains all measurements.
    const measurements = [parseCaptureFixture, readSpokenJob].map(read => {
      // Work exceeds the 100-line limit; the truncated final "make" is rejected by existing guards.
      const expectsError = unit === "fit door, " || unit === "make that, ";
      const smallText = text(5_000), largeText = text(50_000);
      elapsedTime(read, smallText, expectsError);
      elapsedTime(read, largeText, expectsError); // One warm-up per size, excluded from samples.
      // Interleave sizes so changing runner load affects both medians over the same interval.
      const samples = [0, 1, 2].map(() => ({
        small: elapsedTime(read, smallText, expectsError),
        large: elapsedTime(read, largeText, expectsError),
      }));
      const median = (values: number[]) => values.sort((a, b) => a - b)[1]!;
      const smallCpuMs = median(samples.map(sample => sample.small.cpuMs));
      const largeCpuMs = median(samples.map(sample => sample.large.cpuMs));
      return { reader: read.name, smallCpuMs, largeCpuMs, ratio: largeCpuMs / smallCpuMs,
        smallWallMs: median(samples.map(sample => sample.small.wallMs)),
        largeWallMs: median(samples.map(sample => sample.large.wallMs)) };
    });
    console.info("RT_FIX_14_PERF", JSON.stringify({ label, unit, measurements }));
    for (const { reader, largeWallMs, ratio } of measurements) {
      expect.soft(ratio, `${label}: ${reader} 50k/5k CPU ratio`).toBeLessThan(25);
      // The CPU ratio above is the linearity check; this wall-time backstop only catches an absolute blow-up, so it
      // allows a loaded CI runner (one median measured 2.25 s).
      expect.soft(largeWallMs, `${label}: ${reader} 50k backstop (ms)`).toBeLessThan(4_000);
    }
  }, 60_000);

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
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(result.lines[0]!.unitPricePence.value).toBeNull();
    expect(result.questions.some(item => item.question.value.includes("spoken correction"))).toBe(true);
  }, 60_000);
});
