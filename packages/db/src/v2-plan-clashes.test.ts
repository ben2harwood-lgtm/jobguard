import { describe, expect, it } from "vitest";
import { bookedSlots, matchFirmClashes, matchPlanClashes, withAway, type OtherPlan } from "./v2-plan-clashes.js";

const scopeA = "6a1f0d1e-2c3b-4d5e-8f90-a1b2c3d4e5f6";
const scopeB = "7b2e1f2a-3d4c-4e5f-9a01-b2c3d4e5f6a7";
const crewA = "0b5c7a8e-1111-4a2b-9c3d-4e5f6a7b8c9d";
const crewB = "0b5c7a8e-2222-4a2b-9c3d-4e5f6a7b8c9d";
const day = "2026-12-01";
type Changes = { assigneeRef?: string | null | undefined; scheduledDate?: string | null | undefined; assignee?: string };
// An undefined change leaves the field off the task, as an unedited task has it.
const task = (key: string, changes: Changes = {}) => Object.fromEntries(Object.entries(
  { key, scopeItemId: scopeA, assigneeRef: crewA, scheduledDate: day, ...changes }).filter(([, value]) => value !== undefined),
) as OtherPlan["tasks"][number];
const other = (jobId: string, jobTitle: string, tasks: OtherPlan["tasks"]): OtherPlan => ({ jobId, jobTitle, tasks });

describe("V2-E5A same-firm clash matcher", () => {
  it("reports the same crew record on the same day on another job, by its title and date only", () => {
    const result = matchPlanClashes([task("tile"), task("grout", { assigneeRef: crewB })],
      [other("j2", "Bathroom refit", [{ ...task("paint"), scopeItemId: scopeB }])]);
    expect(result).toEqual([{ scopeItemId: scopeA, taskKey: "tile", scheduledDate: day,
      clashes: [{ jobTitle: "Bathroom refit", scheduledDate: day }] }]);
  });

  it("needs the same crew record and the same day", () => {
    const others = [other("j2", "Other", [task("a", { scheduledDate: "2026-12-02" }), task("b", { assigneeRef: crewB })])];
    expect(matchPlanClashes([task("tile")], others)).toEqual([]);
  });

  it("never matches on free-text names, and ignores tasks without a crew record or a date", () => {
    const own = [task("tile", { assigneeRef: undefined, assignee: "Sam" }), task("grout", { assigneeRef: null }),
      task("seal", { scheduledDate: null }), task("prep", { scheduledDate: undefined })];
    const others = [other("j2", "Other", [task("a", { assigneeRef: undefined, assignee: "Sam" }), task("b", { assigneeRef: null }),
      task("c", { scheduledDate: null }), task("d")])];
    expect(matchPlanClashes(own, others)).toEqual([]);
  });

  it("lists each other job once, in title order, however many of its tasks share the slot", () => {
    const others = [other("j3", "Loft", [task("a"), task("b")]), other("j2", "Bathroom", [task("c")])];
    expect(matchPlanClashes([task("tile")], others)[0]!.clashes).toEqual([
      { jobTitle: "Bathroom", scheduledDate: day }, { jobTitle: "Loft", scheduledDate: day }]);
  });

  it("returns nothing when there are no other plans", () => {
    expect(matchPlanClashes([task("tile")], [])).toEqual([]);
  });
});

describe("V2-E5 booked slots", () => {
  it("gives only this plan's crew slots on other jobs, never another crew member's", () => {
    const crewC = "0b5c7a8e-3333-4a2b-9c3d-4e5f6a7b8c9d";
    const own = [task("a"), task("b", { assigneeRef: null })];
    const mixed = other("job-2", "Other", [task("x", { scheduledDate: "2026-12-02" }), task("y", { assigneeRef: crewB }),
      task("z", { assigneeRef: crewC, scheduledDate: "2026-12-03" }), task("w", { scheduledDate: null })]);
    expect(bookedSlots(own, [mixed, other("job-3", "Third", [task("v")])])).toEqual([`${crewA}/2026-12-01`, `${crewA}/2026-12-02`]);
    expect(bookedSlots([task("a", { assigneeRef: null })], [mixed])).toEqual([]);
  });
});

describe("V2-DF-3 away warnings beside the clash list", () => {
  // 2026-12-01 is a Tuesday.
  const weekdays = { crewId: crewA, workingDays: [1, 2, 3, 4, 5], daysOff: [] as string[] };
  it("marks a task on a listed day off or off a working day, and never one with no availability set", () => {
    const own = [task("tile"), task("grout", { scheduledDate: "2026-12-05" }), task("paint", { assigneeRef: crewB })];
    expect(withAway(own, [], [{ ...weekdays, daysOff: [day] }])).toEqual([
      { scopeItemId: scopeA, taskKey: "tile", scheduledDate: day, clashes: [], away: "day_off" },
      { scopeItemId: scopeA, taskKey: "grout", scheduledDate: "2026-12-05", clashes: [], away: "not_working_day" },
    ]);
    expect(withAway(own, [], [weekdays])).toEqual([
      { scopeItemId: scopeA, taskKey: "grout", scheduledDate: "2026-12-05", clashes: [], away: "not_working_day" }]);
    expect(withAway(own, [], [])).toEqual([]);
  });

  it("keeps one row for a task that clashes and is away, and ignores tasks with no day or no crew record", () => {
    const clash = { scopeItemId: scopeA, taskKey: "tile", scheduledDate: day,
      clashes: [{ jobTitle: "Bathroom refit", scheduledDate: day }] };
    const own = [task("tile"), task("open", { scheduledDate: null }), task("typed", { assigneeRef: null, assignee: "Sam" })];
    expect(withAway(own, [clash], [{ ...weekdays, daysOff: [day] }])).toEqual([{ ...clash, away: "day_off" }]);
  });
});

describe("DB-C12a firm-wide double bookings", () => {
  const names = new Map([[crewA, "Lee Fictional"], [crewB, "Ann Fictional"]]);
  it("lists a crew record booked on two jobs on one day once, with both jobs, soonest first", () => {
    const plans = [other("j1", "Loft", [task("a"), task("b"), task("c", { assigneeRef: crewB, scheduledDate: "2026-11-30" })]),
      other("j2", "Bathroom", [task("d"), task("e", { assigneeRef: crewB, scheduledDate: "2026-11-30" })]),
      other("j3", "Porch", [task("f")])];
    expect(matchFirmClashes(plans, names, "2026-11-30", "2026-12-31")).toEqual([
      { crewId: crewB, crewName: "Ann Fictional", date: "2026-11-30", jobs: [{ id: "j2", title: "Bathroom" }, { id: "j1", title: "Loft" }] },
      { crewId: crewA, crewName: "Lee Fictional", date: day, jobs: [{ id: "j2", title: "Bathroom" }, { id: "j1", title: "Loft" }, { id: "j3", title: "Porch" }] },
    ]);
  });
  it("leaves out past days, days after the last one, two tasks on one job, different days and typed names; two jobs with one title are still two", () => {
    expect(matchFirmClashes([other("j1", "Loft", [task("a")]), other("j2", "Bathroom", [task("b")])], names, "2026-12-02", "2026-12-31")).toEqual([]);
    expect(matchFirmClashes([other("j1", "Loft", [task("a")]), other("j2", "Bathroom", [task("b")])], names, "2026-11-01", "2026-11-30")).toEqual([]);
    expect(matchFirmClashes([other("j1", "Loft", [task("a"), task("b")])], names, day, "2026-12-31")).toEqual([]);
    expect(matchFirmClashes([other("j1", "Loft", [task("a")]), other("j2", "Bathroom", [task("b", { scheduledDate: "2026-12-02" }),
      task("c", { assigneeRef: undefined, assignee: "Lee Fictional" })])], names, day, "2026-12-31")).toEqual([]);
    expect(matchFirmClashes([other("j1", "Same", [task("a")]), other("j2", "Same", [task("b")])], names, day, "2026-12-31")[0]!.jobs.map(job => job.id)).toEqual(["j1", "j2"]);
  });
  it("keeps a clash whose crew record has no readable name", () => {
    expect(matchFirmClashes([other("j1", "Loft", [task("a")]), other("j2", "Bathroom", [task("b")])], new Map(), day, day)[0]!.crewName).toBe("A crew member");
  });
});
