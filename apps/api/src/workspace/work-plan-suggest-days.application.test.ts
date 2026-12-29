import { WorkPlanError, WorkPlanRepository } from "@jobguard/db";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PracticeAccess } from "../practice-access.js";
import { FixtureReadinessAdapters } from "../readiness-adapters.js";
import { englandAndWalesBankHolidays } from "../v2-holiday-calendar.js";
import { WorkPlanApplication } from "./work-plan.application.js";

const job = "00000000-0000-4000-8000-0000000000aa", quoteRevisionId = "00000000-0000-4000-8000-0000000000ab";
const tiling = "00000000-0000-4000-8000-000000000001", painting = "00000000-0000-4000-8000-000000000002";
const variation = "00000000-0000-4000-8000-0000000000f1";
const context = { tenantId: "00000000-0000-4000-8000-0000000000ee" };
// Monday 4 Jan 2027, 9am London.
const now = new Date("2027-01-04T09:00:00Z");
const task = (scopeItemId: string, key: string, position: number, durationMinutes: number, scheduledDate: string | null = null) =>
  ({ key, scopeItemId, title: `${key} title`, trade: "tiling", durationMinutes, position, dependsOn: [], scheduledDate });
const plan = (tasks: unknown[]) => ({ jobId: job, quoteRevisionId, version: 7, tasks, unplanned: [],
  scopeItems: [{ scopeItemId: painting, variationRevisionId: variation }] });
const command = (changes = {}) => ({ version: "work-plan-suggest-days.v1" as const, quoteRevisionId, expectedVersion: 7,
  startDate: "2027-01-05", ...changes });

describe("CW-23 suggest days (fake repositories)", () => {
  let edits: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    vi.spyOn(PracticeAccess.prototype, "job").mockResolvedValue({ context } as never);
    vi.spyOn(WorkPlanRepository.prototype, "readCurrent").mockResolvedValue(plan([
      task(tiling, "prep", 1, 240), task(tiling, "tile", 2, 480), task(painting, "paint", 3, 960),
      task(painting, "skirting", 4, 60), task(tiling, "grout", 5, 60, "2027-02-01"),
    ]) as never);
    edits = vi.spyOn(WorkPlanRepository.prototype, "editTogether").mockResolvedValue([] as never);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const app = () => new WorkPlanApplication({} as Pool, "session",
    new FixtureReadinessAdapters({ weather: [], holidays: [englandAndWalesBankHolidays] }));

  it("D5 makes a plan with days from the next working day, leaving the builder's day alone", async () => {
    const open = vi.spyOn(WorkPlanRepository.prototype, "open").mockResolvedValue(plan([]) as never);
    await app().make(job, { version: "work-plan-make-command.v1" }, new Date("2027-03-25T12:00:00Z"));
    const initial = open.mock.calls[0]![2]!;
    expect(initial.sessionId).toBe("session");
    const commands = initial.edits(plan([task(tiling, "prep", 1, 480), task(tiling, "tile", 2, 240, "2027-04-02"),
      task(painting, "paint", 3, 240)]) as never);
    expect(commands.map(edit => [edit.taskKey, edit.changes.scheduledDate, edit.expectedVersion])).toEqual([
      ["prep", "2027-03-30", 7], ["paint", "2027-03-31", 8],
    ]);
    expect(commands[1]?.variationRevisionId).toBe(variation);
  });

  it("saves a day for each task without one, together, as ordinary edits on the plan the builder saw", async () => {
    await expect(app().suggestDays(job, command(), now)).resolves.toEqual({ suggested: 4, bankHolidaysChecked: true, bankHolidaysCheckedThrough: "2027-12-31" });
    expect(edits).toHaveBeenCalledTimes(1);
    const [, , session, sent] = edits.mock.calls[0]! as [unknown, string, string, { expectedVersion: number; taskKey: string;
      variationRevisionId?: string; changes: unknown }[]];
    expect(session).toBe("session");
    expect(sent.map(edit => [edit.taskKey, edit.expectedVersion, edit.changes])).toEqual([
      ["prep", 7, { scheduledDate: "2027-01-05" }], ["tile", 8, { scheduledDate: "2027-01-06" }],
      ["paint", 9, { scheduledDate: "2027-01-07" }], ["skirting", 10, { scheduledDate: "2027-01-11" }],
    ]);
    // An approved extra's edit names the revision it was planned from; the grout day the builder set is left alone.
    expect(sent.find(edit => edit.taskKey === "paint")?.variationRevisionId).toBe(variation);
    expect(sent.some(edit => edit.taskKey === "grout")).toBe(false);
  });

  it("skips England and Wales bank holidays", async () => {
    vi.mocked(WorkPlanRepository.prototype.readCurrent).mockResolvedValue(plan([task(tiling, "prep", 1, 480), task(tiling, "tile", 2, 480)]) as never);
    await app().suggestDays(job, command({ startDate: "2027-03-25" }), now);
    const sent = edits.mock.calls[0]![3] as { changes: { scheduledDate: string } }[];
    // Thursday 25 March, then Good Friday, the weekend and Easter Monday are skipped.
    expect(sent.map(edit => edit.changes.scheduledDate)).toEqual(["2027-03-25", "2027-03-30"]);
  });

  it("says when a suggested day is past the bank holiday calendar, or the calendar is unavailable (Codex P2)", async () => {
    vi.mocked(WorkPlanRepository.prototype.readCurrent).mockResolvedValue(plan([task(tiling, "prep", 1, 480), task(tiling, "tile", 2, 480)]) as never);
    // Friday 31 Dec 2027 is inside the calendar, Monday 3 Jan 2028 (a substitute bank holiday) is not.
    await expect(app().suggestDays(job, command({ startDate: "2027-12-31" }), now))
      .resolves.toEqual({ suggested: 2, bankHolidaysChecked: false, bankHolidaysCheckedThrough: "2027-12-31" });
    const unavailable = new WorkPlanApplication({} as Pool, "session", new FixtureReadinessAdapters({ weather: [], holidays: [] }));
    await expect(unavailable.suggestDays(job, command(), now))
      .resolves.toEqual({ suggested: 2, bankHolidaysChecked: false, bankHolidaysCheckedThrough: null });
  });

  it("is a version conflict, with nothing saved, when the plan moved on since it was shown", async () => {
    await expect(app().suggestDays(job, command({ expectedVersion: 6 }), now)).rejects.toThrow(new WorkPlanError("WORK_PLAN_VERSION_CONFLICT"));
    await expect(app().suggestDays(job, command({ quoteRevisionId: variation }), now)).rejects.toThrow(new WorkPlanError("WORK_PLAN_VERSION_CONFLICT"));
    expect(edits).not.toHaveBeenCalled();
  });

  it("refuses a start in the past or more than three years ahead", async () => {
    for (const startDate of ["2027-01-03", "2030-01-05", "not a date"]) {
      await expect(app().suggestDays(job, command({ startDate }), now)).rejects.toThrow(new WorkPlanError("WORK_PLAN_INVALID_EDIT"));
    }
    expect(edits).not.toHaveBeenCalled();
  });

  it("saves nothing when every task already has a day", async () => {
    vi.mocked(WorkPlanRepository.prototype.readCurrent).mockResolvedValue(plan([task(tiling, "prep", 1, 240, "2027-01-08")]) as never);
    await expect(app().suggestDays(job, command(), now)).resolves.toEqual({ suggested: 0, bankHolidaysChecked: true, bankHolidaysCheckedThrough: "2027-12-31" });
    expect(edits).not.toHaveBeenCalled();
  });

  it("is closed outside the local V2 app", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
    await expect(app().suggestDays(job, command(), now)).rejects.toThrow("SYNTHETIC_MODE_REQUIRED");
  });
});
