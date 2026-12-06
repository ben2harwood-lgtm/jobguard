import { describe, expect, it } from "vitest";
import { isCheckView } from "./afternoon-check";

const jobId = "00000000-0000-4000-8000-000000000001";
const scopeItemId = "00000000-0000-4000-8000-000000000010";
const view = { version: "v2-afternoon-check.v1", jobId, planVersion: 3, planMade: true, quoteRevisionId: "00000000-0000-4000-8000-0000000000ab", workday: "2026-12-11", calendar: "known",
  calendarName: "England and Wales calendar", tasks: [{ scopeItemId, taskKey: "tile", title: "Tile the floor", state: "blocked",
    reasons: ["2 packs of Fictional tile still needed"], crewClash: "no clash", swap: { withScopeItemId: scopeItemId, withTaskKey: "grout",
      withTitle: "Grout", fromDate: "2026-12-14", toDate: "2026-12-11", planVersion: 3 } }] };

describe("V2-E4 Tomorrow card", () => {
  it("shows only a versioned check for the job asked about", () => {
    expect(isCheckView(view, jobId)).toBe(true);
    expect(isCheckView(view, scopeItemId)).toBe(false);
    expect(isCheckView({ ...view, version: "v2-afternoon-check.v0" }, jobId)).toBe(false);
    expect(isCheckView({ ...view, tasks: [{ ...view.tasks[0], state: "maybe" }] }, jobId)).toBe(false);
    expect(isCheckView({ ...view, tasks: [{ ...view.tasks[0], swap: { fromDate: "2026-12-14" } }] }, jobId)).toBe(false);
    expect(isCheckView({ ...view, quoteRevisionId: 5 }, jobId)).toBe(false);
    expect(isCheckView(null, jobId)).toBe(false);
    expect(isCheckView({ ...view, tasks: [{ ...view.tasks[0], crewClash: "clash" }] }, jobId)).toBe(true);
    expect(isCheckView({ ...view, tasks: [{ ...view.tasks[0], crewClash: "Other job" }] }, jobId)).toBe(false);
    expect(isCheckView({ ...view, tasks: [{ ...view.tasks[0], crewClash: undefined }] }, jobId)).toBe(false);
  });
});
