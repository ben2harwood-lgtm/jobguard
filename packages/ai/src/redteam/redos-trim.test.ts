import { performance } from "node:perf_hooks";
import { describe, expect, it, test } from "vitest";
import { readSpokenJob } from "../context-reader.js";

function measureRead(text: string) {
  readSpokenJob("warmup", text);
  const samples = Array.from({ length: 5 }, () => {
    const start = process.cpuUsage();
    const job = readSpokenJob("redos", text);
    const cpu = process.cpuUsage(start);
    return { job, elapsedMs: (cpu.user + cpu.system) / 1_000 };
  });
  const median = samples.sort((a, b) => a.elapsedMs - b.elapsedMs)[2]!;
  console.info(`redos-trim CPU median (${text.length} chars): ${median.elapsedMs} ms`);
  return median;
}

describe("RT-FIX-1 description trimming", () => {
  it("reads 24 spaces followed by x in under 50 ms", () => {
    const text = `Paint walls${" ".repeat(24)}x`;
    const { job, elapsedMs } = measureRead(text);
    expect(elapsedMs, "24 spaces followed by x").toBeLessThan(50);
    expect(job.lines[0]!.description.value).toBe(text.slice(0, 500));
  });

  // RT-FIX-21 repair 4: F-009 is closed (linear trims and whitespace runs entered once), so this is a passing pin now.
  test("F-009 other regexes stay fast on 5,000 spaces (closed by RT-FIX-21 repair 4)", () => {
    const text = `Paint walls${" ".repeat(5_000)}x`;
    // Warm up once, then take the best of three, so a cold module or a busy CI runner can't fail a linear read.
    // A backtracking regex would still take seconds on every attempt.
    readSpokenJob("redos", text);
    let elapsedMs = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const start = performance.now();
      readSpokenJob("redos", text);
      elapsedMs = Math.min(elapsedMs, performance.now() - start);
    }
    // ~6 ms locally; a loaded CI runner measured 66 ms. The backtracking version takes ~180 ms locally, so 100 ms sits between them.
    expect(elapsedMs, "5,000 spaces followed by x").toBeLessThan(100);
  });

  it("reads 5,000 spaces followed by x in under 2,000 ms", () => {
    const text = `Paint walls${" ".repeat(5_000)}x`;
    const { job, elapsedMs } = measureRead(text);
    expect(elapsedMs, "5,000 spaces followed by x").toBeLessThan(2_000);
    expect(job.lines[0]!.description.value).toBe(text.slice(0, 500));
  });

  it.each([
    ["Paint walls for 200", "Paint walls"],
    ["Paint walls at 200", "Paint walls"],
    ["Paint walls FOR AT for 200", "Paint walls"],
    ["Paint walls\tfor\u00a0AT 200", "Paint walls"],
    ["Paint walls for at", "Paint walls"],
    ["Paint walls format for 200", "Paint walls format"],
    ["Paint walls atfor 200", "Paint walls atfor 200"],
    ["Paint walls x", "Paint walls x"],
  ])("preserves the description and citation for %j", (text, description) => {
    const job = readSpokenJob("trim", text);
    expect(job.lines).toHaveLength(1);
    expect(job.lines[0]!.description).toEqual({
      value: description,
      provenance: { kind: "extracted", span: {
        sourceId: "trim", sourceVersion: 1, start: 0, end: description.length,
      } },
    });
  });
});
