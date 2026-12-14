import { describe, expect, it } from "vitest";
import { isProgressView, latestByTask } from "./task-progress";

const jobId = "00000000-0000-4000-8000-000000000001";
const scopeItemId = "00000000-0000-4000-8000-000000000010";
const row = (version: number, kind: string, taskKey = "tile") =>
  ({ commandId: `c${version}${taskKey}`, scopeItemId, taskKey, version, kind, note: kind === "done" ? "" : "Why" });
const view = { version: "v2-task-progress-view.v1", jobId, progress: [row(1, "done"), row(2, "blocked")] };

describe("V2-F1 Progress on site card", () => {
  it("shows only a versioned progress view for the job asked about", () => {
    expect(isProgressView(view, jobId)).toBe(true);
    expect(isProgressView(view, scopeItemId)).toBe(false);
    expect(isProgressView({ ...view, version: "v2-task-progress-view.v0" }, jobId)).toBe(false);
    expect(isProgressView({ ...view, progress: [row(1, "proof")] }, jobId)).toBe(false);
    expect(isProgressView({ ...view, progress: [{ ...row(1, "done"), version: "1" }] }, jobId)).toBe(false);
    expect(isProgressView(null, jobId)).toBe(false);
  });
  it("keeps the latest row per task, whatever order the rows come in", () => {
    const latest = latestByTask([row(2, "blocked"), row(1, "done"), row(1, "changed", "grout")] as never);
    expect(latest.get(`${scopeItemId}/tile`)).toMatchObject({ version: 2, kind: "blocked" });
    expect(latest.get(`${scopeItemId}/grout`)).toMatchObject({ version: 1, kind: "changed" });
    expect(latest.size).toBe(2);
  });
});
