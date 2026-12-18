import { describe, expect, it } from "vitest";
import { fridayCommandV1, fridayContentFromPlan, fridayContentV1, fridayMessage, fridayWeekDates } from "../src/v2-friday-update.js";
import { FridayUpdateRepository } from "../src/v2-friday-update-repository.js";
import type { Pool } from "pg";

const week = "2026-11-23";
const base = { schema: "friday-command.v1", week, commandId: "11111111-1111-4111-8111-111111111111",
  expectedVersion: 0, clientCreatedAt: "2026-11-25T00:00:00Z" };
describe("V2-K3 safe customer content", () => {
  it("uses scheduled dates, including Monday boundaries, without claiming completion", () => {
    const content = fridayContentFromPlan(week, [
      { title: "Before", scheduledDate: "2026-11-22" }, { title: "Tiling", scheduledDate: week },
      { title: "Grout", scheduledDate: "2026-11-29" }, { title: "Paint", scheduledDate: "2026-11-30" },
      { title: "Later", scheduledDate: "2026-12-07" }, { title: "Not scheduled" },
    ]);
    expect(content).toEqual({ schema: "friday-content.v1", thisWeek: ["Tiling", "Grout"], nextWeek: ["Paint"], photos: [] });
    expect(fridayWeekDates(week)).toEqual([week, "2026-11-30", "2026-12-07"]);
    expect(() => fridayWeekDates("2026-11-27")).toThrow("FRIDAY_WEEK_MUST_START_MONDAY");
  });
  it("ignores private notes, photos, findings and all other fields in plan input", () => {
    const safe = [{ title: "Tile the splashback", scheduledDate: week }];
    const privatePair = safe.map(task => ({ ...task, diary: "private diary marker", finding: "hidden marker", photos: ["other-job-photo"], amount: "999.99" }));
    expect(fridayContentFromPlan(week, privatePair)).toEqual(fridayContentFromPlan(week, safe));
    expect(fridayMessage({ week, content: fridayContentFromPlan(week, privatePair) })).not.toMatch(/private|hidden|other-job|999/);
  });
  it("writes the customer's week in plain UK words independent of timezone", () => {
    const message = fridayMessage({ week: "2027-01-11", content: fridayContentFromPlan("2027-01-11", []) });
    expect(message).toContain("Your Friday update · week of Monday 11 January 2027");
    expect(message).not.toContain("2027-01-11");
  });
  it("has identical empty wording regardless of excluded private data", () => {
    expect(fridayMessage({ week, content: fridayContentFromPlan(week, []) })).toContain("No photos this week.");
    expect(fridayContentFromPlan(week, [{ title: "£500", scheduledDate: week }])).toEqual(fridayContentFromPlan(week, []));
  });
  it.each(["£10", "GBP 10", "10.00", "100 pence", "20 pounds", "$10", "€2"])("refuses amounts in edited text: %s", value => {
    expect(fridayContentV1.safeParse({ schema: "friday-content.v1", thisWeek: [value], nextWeek: [], photos: [] }).success).toBe(false);
  });
  it("refuses smuggled fields and photo references before saving or sending", () => {
    const content = fridayContentFromPlan(week, []);
    for (const extra of [{ prices: [] }, { privateNotes: [] }, { photos: ["withdrawn-photo"] }, { decisions: [] }])
      expect(fridayContentV1.safeParse({ ...content, ...extra }).success).toBe(false);
    expect(fridayCommandV1.safeParse({ ...base, action: "prepare", actor: "forged" }).success).toBe(false);
    expect(fridayCommandV1.safeParse({ ...base, action: "send" }).success).toBe(false);
  });
  it("refuses non-V2 before database access", async () => {
    const previous = process.env.JOBGUARD_LOCAL_V2;
    process.env.JOBGUARD_LOCAL_V2 = "0";
    try { await expect(new FridayUpdateRepository({} as Pool).read({} as never, base.commandId, week)).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" }); }
    finally { if (previous === undefined) delete process.env.JOBGUARD_LOCAL_V2; else process.env.JOBGUARD_LOCAL_V2 = previous; }
  });
});

describe("CW-05 this week includes what happened on site", () => {
  const scope = "33333333-3333-4333-8333-333333333333";
  const tasks = [
    { title: "Tile the splashback", scheduledDate: week, key: "tile", scopeItemId: scope },
    { title: "Grout and seal", scheduledDate: "2026-12-01", key: "grout", scopeItemId: scope },
    { title: "Unscheduled finish", key: "finish", scopeItemId: scope },
  ];
  const site = (events: { kind: string; factAt: string }[], progress: { taskKey: string; kind: string; recordedAt: string }[] = []) =>
    ({ events, progress: progress.map(row => ({ scopeItemId: scope, ...row })) });
  it("a job finished on site this week says so, even with nothing scheduled", () => {
    const content = fridayContentFromPlan(week, [], [], site([{ kind: "first_site_evidence", factAt: "2026-11-24T09:00:00Z" },
      { kind: "finished_on_site", factAt: "2026-11-27T16:00:00Z" }]));
    expect(content.thisWeek).toEqual(["Work started on site", "Finished on site"]);
    expect(fridayMessage({ week, content })).not.toContain("No work scheduled this week.");
  });
  it("tasks marked Done this week are listed as done, scheduled or not; a later Blocked undoes it", () => {
    const content = fridayContentFromPlan(week, tasks, [], site([], [
      { taskKey: "tile", kind: "done", recordedAt: "2026-11-25T10:00:00Z" },
      { taskKey: "finish", kind: "done", recordedAt: "2026-11-26T10:00:00Z" },
      { taskKey: "grout", kind: "done", recordedAt: "2026-11-26T11:00:00Z" },
      { taskKey: "grout", kind: "blocked", recordedAt: "2026-11-26T12:00:00Z" },
    ]));
    expect(content.thisWeek).toEqual(["Tile the splashback (done)", "Unscheduled finish (done)"]);
    expect(content.nextWeek).toEqual(["Grout and seal"]);
  });
  it("events and progress from other weeks, and a cancelled finish, are left out", () => {
    const content = fridayContentFromPlan(week, tasks, [], site([
      { kind: "first_site_evidence", factAt: "2026-11-16T09:00:00Z" },
      { kind: "finished_on_site", factAt: "2026-11-27T16:00:00Z" }, { kind: "finished_cancelled", factAt: "2026-11-27T17:00:00Z" },
    ], [{ taskKey: "finish", kind: "done", recordedAt: "2026-11-30T00:30:00Z" }]));
    expect(content.thisWeek).toEqual(["Tile the splashback"]);
  });
  it("the London day decides the week: Sunday 23:30 in London is still this week", () => {
    const content = fridayContentFromPlan(week, [], [], site([{ kind: "finished_on_site", factAt: "2026-11-29T23:30:00Z" }]));
    expect(content.thisWeek).toEqual(["Finished on site"]);
  });
  it("a done task with a 400-character title is shortened so its done line still fits, scheduled or not", () => {
    const long = (word: string) => `${word} ${"x".repeat(399 - word.length)}`;
    expect(long("Tile")).toHaveLength(400);
    const content = fridayContentFromPlan(week, [
      { title: long("Tile"), scheduledDate: week, key: "tile", scopeItemId: scope },
      { title: long("Finish"), key: "finish", scopeItemId: scope },
    ], [], site([], [
      { taskKey: "tile", kind: "done", recordedAt: "2026-11-25T10:00:00Z" },
      { taskKey: "finish", kind: "done", recordedAt: "2026-11-26T10:00:00Z" },
    ]));
    expect(content.thisWeek).toHaveLength(2);
    for (const [i, word] of ["Tile", "Finish"].entries()) {
      expect(content.thisWeek[i]!.length).toBeLessThanOrEqual(400);
      expect(content.thisWeek[i]).toMatch(new RegExp(`^${word} x+… \\(done\\)$`));
    }
    expect(fridayContentFromPlan(week, [{ title: "a".repeat(393), key: "tile", scopeItemId: scope }], [],
      site([], [{ taskKey: "tile", kind: "done", recordedAt: "2026-11-25T10:00:00Z" }])).thisWeek[0]).toHaveLength(400);
  });
});
