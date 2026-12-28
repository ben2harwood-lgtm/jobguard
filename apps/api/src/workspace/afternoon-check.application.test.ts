import { CrewContactRepository, OpenFactRepository, PlanClashRepository, QuoteRoomRepository, StockRepository, TaskProgressRepository, WorkPlanError, WorkPlanRepository, type OpenFact } from "@jobguard/db";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PracticeAccess } from "../practice-access.js";
import { FixtureReadinessAdapters } from "../readiness-adapters.js";
import { englandAndWalesBankHolidays } from "../v2-holiday-calendar.js";
import { AfternoonCheckApplication, noCompletionRecord } from "./afternoon-check.application.js";

const job = "00000000-0000-4000-8000-0000000000aa", quoteRevisionId = "00000000-0000-4000-8000-0000000000ab";
const tiling = "00000000-0000-4000-8000-000000000001", painting = "00000000-0000-4000-8000-000000000002";
const crew = "00000000-0000-4000-8000-0000000000c1";
const context = { tenantId: "00000000-0000-4000-8000-0000000000ee" };
// Thursday 10 Dec 2026 at 3pm London: tomorrow is Friday 11 Dec.
const now = new Date("2026-12-10T15:00:00Z");
const task = (scopeItemId: string, key: string, scheduledDate: string, extra = {}) => ({ key, scopeItemId, title: `${key} title`,
  trade: "tiling", durationMinutes: 60, position: 1, dependsOn: [], materialNeeds: [], proofPoints: [], customerChoices: [],
  scheduledDate, assigneeRef: crew, ...extra });
const plan = (tasks: unknown[]) => ({ jobId: job, quoteRevisionId, version: 3, tasks, scopeItems: [], unplanned: [] });
const openFact = (changes: Partial<OpenFact> = {}) => ({ id: "f", kind: "merchant_delivery_date", scopeItemId: painting,
  planTask: { quoteRevisionId, taskKey: "paint" }, status: "open", answer: null,
  detail: { kind: "merchant_delivery_date", item: "Fictional paint" }, ...changes }) as unknown as OpenFact;

describe("V2-E4 afternoon check application (fake repositories)", () => {
  let edits: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    vi.spyOn(PracticeAccess.prototype, "job").mockResolvedValue({ context } as never);
    vi.spyOn(CrewContactRepository.prototype, "list").mockResolvedValue([{ crewId: crew }] as never);
    vi.spyOn(WorkPlanRepository.prototype, "readCurrent").mockResolvedValue(plan([
      task(tiling, "tile", "2026-12-11"), task(painting, "paint", "2026-12-11"), task(painting, "skirting", "2026-12-15"),
    ]) as never);
    vi.spyOn(OpenFactRepository.prototype, "read").mockResolvedValue([openFact()]);
    vi.spyOn(StockRepository.prototype, "read").mockResolvedValue({ jobId: job, deliveries: [], lines: [
      { scopeItemId: tiling, lineKey: "t", product: "Fictional tile", setAsidePacks: "0", receivedPacks: "4",
        availablePacks: "4", requiredPacks: "6", shortPacks: "2" },
    ] } as never);
    vi.spyOn(PlanClashRepository.prototype, "bookedElsewhere").mockResolvedValue({ slots: [], uncheckedCrew: [] });
    vi.spyOn(QuoteRoomRepository.prototype, "roomsOf").mockResolvedValue(new Map());
    edits = vi.spyOn(WorkPlanRepository.prototype, "editTogether").mockResolvedValue([] as never);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const app = (adapters = new FixtureReadinessAdapters({ weather: [], holidays: [englandAndWalesBankHolidays] })) =>
    new AfternoonCheckApplication({} as Pool, "session", adapters, noCompletionRecord);

  it("shows blocked and waiting with reasons, and one same-crew swap, from the firm's repositories", async () => {
    const view = await app().read(job, now);
    expect(view).toMatchObject({ planMade: true, quoteRevisionId, workday: "2026-12-11", calendar: "known", calendarName: "England and Wales calendar" });
    expect(view.tasks).toEqual([
      { scopeItemId: tiling, taskKey: "tile", title: "tile title", state: "blocked", reasons: ["2 packs of Fictional tile still needed"],
        swap: { withScopeItemId: painting, withTaskKey: "skirting", withTitle: "skirting title", fromDate: "2026-12-15", toDate: "2026-12-11", planVersion: 3 }, crewClash: "no clash" },
      { scopeItemId: painting, taskKey: "paint", title: "paint title", state: "waiting", reasons: ["Waiting for a delivery date: Fictional paint"],
        swap: { withScopeItemId: painting, withTaskKey: "skirting", withTitle: "skirting title", fromDate: "2026-12-15", toDate: "2026-12-11", planVersion: 3 }, crewClash: "no clash" },
    ]);
  });
  it("says clash for a task whose crew record is booked on another of the firm's jobs that day, and never which job", async () => {
    const booked = vi.mocked(PlanClashRepository.prototype.bookedElsewhere).mockResolvedValue({ slots: [`${crew}/2026-12-11`], uncheckedCrew: [] });
    const view = await app().read(job, now);
    // The lookup is given the same plan revision the check assesses, so the two can't disagree.
    const plan = await vi.mocked(WorkPlanRepository.prototype.readCurrent).mock.results[0]!.value as { tasks: unknown[] };
    expect(booked).toHaveBeenCalledWith(context, job, plan.tasks);
    expect(view.tasks.map(row => [row.taskKey, row.state, row.crewClash, row.reasons.includes("Crew booked on another job that day")]))
      .toEqual([["tile", "blocked", "clash", true], ["paint", "blocked", "clash", true]]);
    expect(view.tasks.every(row => row.swap === undefined)).toBe(true);
  });
  // H1 CL-08: another job's plan couldn't be read. The check still answers; only that crew's rows say unknown.
  it("still answers when another job's plan couldn't be read, and says unknown only for the crew it books", async () => {
    vi.mocked(PlanClashRepository.prototype.bookedElsewhere).mockResolvedValue({ slots: [], uncheckedCrew: [crew] });
    const view = await app().read(job, now);
    expect(view.tasks.map(row => [row.taskKey, row.crewClash])).toEqual([["tile", "unknown"], ["paint", "unknown"]]);
    vi.mocked(PlanClashRepository.prototype.bookedElsewhere).mockResolvedValue({ slots: [], uncheckedCrew: ["someone-else"] });
    expect((await app().read(job, now)).tasks.map(row => row.crewClash)).toEqual(["no clash", "no clash"]);
  });
  it("reads builder-recorded progress by default: a predecessor recorded Done is complete, Blocked is not done", async () => {
    vi.mocked(WorkPlanRepository.prototype.readCurrent).mockResolvedValue(plan([task(tiling, "tile", "2026-12-10"),
      task(painting, "paint", "2026-12-11", { dependsOn: [{ scopeItemId: tiling, templateTaskKey: "tile" }] })]) as never);
    vi.mocked(OpenFactRepository.prototype.read).mockResolvedValue([]);
    const completion = vi.spyOn(TaskProgressRepository.prototype, "completion").mockResolvedValue({});
    const progressApp = new AfternoonCheckApplication({} as Pool, "session",
      new FixtureReadinessAdapters({ weather: [], holidays: [englandAndWalesBankHolidays] }));
    const paint = async () => (await progressApp.read(job, now)).tasks.find(row => row.taskKey === "paint")!;
    expect((await paint()).reasons).toContain("Not recorded as done yet: tile title");
    expect(completion).toHaveBeenCalledWith(context, job);
    completion.mockResolvedValue({ [`${tiling}/tile`]: true });
    expect((await paint()).reasons).not.toContain("Not recorded as done yet: tile title");
    expect((await paint()).state).toBe("ready");
    completion.mockResolvedValue({ [`${tiling}/tile`]: false });
    expect(await paint()).toMatchObject({ state: "blocked", reasons: ["tile title is not done"] });
  });
  it("labels each row with its quote room, read for the plan's own quote revision", async () => {
    const rooms = vi.mocked(QuoteRoomRepository.prototype.roomsOf).mockResolvedValue(new Map([[tiling, "Kitchen"]]));
    const view = await app().read(job, now);
    expect(rooms).toHaveBeenCalledWith(context, quoteRevisionId);
    expect(view.tasks.map(row => [row.taskKey, row.room])).toEqual([["tile", "Kitchen"], ["paint", undefined]]);
  });
  it("reads each task's own Done or Blocked: Done is done with no swap, Blocked blocks", async () => {
    const progressApp = (record: Record<string, boolean>) => new AfternoonCheckApplication({} as Pool, "session",
      new FixtureReadinessAdapters({ weather: [], holidays: [englandAndWalesBankHolidays] }), async () => record);
    const done = await progressApp({ [`${tiling}/tile`]: true }).read(job, now);
    expect(done.tasks[0]).toMatchObject({ taskKey: "tile", state: "done", reasons: ["Already recorded as done"] });
    expect(done.tasks[0]!.swap).toBeUndefined();
    const blocked = await progressApp({ [`${painting}/paint`]: false }).read(job, now);
    expect(blocked.tasks[1]).toMatchObject({ taskKey: "paint", state: "blocked" });
    expect(blocked.tasks[1]!.reasons[0]).toBe("Recorded as blocked on site");
  });
  it("treats a crew ref that is not one of the firm's crew records as no crew", async () => {
    vi.mocked(CrewContactRepository.prototype.list).mockResolvedValue([]);
    const view = await app().read(job, now);
    expect(view.tasks[0]).toMatchObject({ state: "blocked", reasons: ["2 packs of Fictional tile still needed", "No crew assigned"] });
    expect(view.tasks[0]!.swap).toBeUndefined();
  });
  it("calls every task waiting when the holiday reading is missing or refused", async () => {
    const view = await app(new FixtureReadinessAdapters({ weather: [], holidays: [] })).read(job, now);
    expect(view.calendar).toBe("unknown");
    expect(view.tasks.every(row => row.state === "waiting" && row.reasons[0] === "Workday calendar unknown" && !row.swap)).toBe(true);
  });
  it("applies a swap as two plan edits in one call, with the check's dates and consecutive versions", async () => {
    await app().applySwap(job, { version: "v2-afternoon-check-swap.v1", scopeItemId: tiling, taskKey: "tile",
      withScopeItemId: painting, withTaskKey: "skirting", quoteRevisionId, planVersion: 3 }, now);
    const [, , session, sent] = edits.mock.calls[0]!;
    expect(session).toBe("session");
    expect((sent as { scopeItemId: string; taskKey: string; expectedVersion: number; changes: object; quoteRevisionId: string }[])
      .map(({ scopeItemId, taskKey, expectedVersion, changes, quoteRevisionId: revision }) => ({ scopeItemId, taskKey, expectedVersion, changes, revision })))
      .toEqual([
        { scopeItemId: painting, taskKey: "skirting", expectedVersion: 3, changes: { scheduledDate: "2026-12-11" }, revision: quoteRevisionId },
        { scopeItemId: tiling, taskKey: "tile", expectedVersion: 4, changes: { scheduledDate: "2026-12-15" }, revision: quoteRevisionId },
      ]);
  });
  it("refuses a stale plan version, another quote revision, or a swap that is no longer proposed, writing nothing", async () => {
    const swap = { version: "v2-afternoon-check-swap.v1" as const, scopeItemId: tiling, taskKey: "tile",
      withScopeItemId: painting, withTaskKey: "skirting", quoteRevisionId, planVersion: 3 };
    // Plan versions restart when the quote changes: the same version number on another revision is still stale.
    await expect(app().applySwap(job, { ...swap, quoteRevisionId: "00000000-0000-4000-8000-0000000000ac" }, now))
      .rejects.toMatchObject({ code: "WORK_PLAN_VERSION_CONFLICT" });
    await expect(app().applySwap(job, { ...swap, quoteRevisionId: undefined } as never, now)).rejects.toBeInstanceOf(WorkPlanError);
    await expect(app().applySwap(job, { ...swap, planVersion: 2 }, now)).rejects.toMatchObject({ code: "WORK_PLAN_VERSION_CONFLICT" });
    await expect(app().applySwap(job, { ...swap, withTaskKey: "paint" }, now)).rejects.toMatchObject({ code: "WORK_PLAN_VERSION_CONFLICT" });
    await expect(app().applySwap(job, { ...swap, extra: 1 } as never, now)).rejects.toBeInstanceOf(WorkPlanError);
    expect(edits).not.toHaveBeenCalled();
  });
  it("is local V2 only", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
    await expect(app().read(job, now)).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
  });
  it("pins the checked-in calendar to the gov.uk England and Wales bank holidays (as of 6 Dec 2026)", () => {
    expect(englandAndWalesBankHolidays.holidays).toEqual([
      "2026-01-01", "2026-04-03", "2026-04-06", "2026-05-04", "2026-05-25", "2026-08-31", "2026-12-25", "2026-12-28",
      "2027-01-01", "2027-03-26", "2027-03-29", "2027-05-03", "2027-05-31", "2027-08-30", "2027-12-27", "2027-12-28",
    ]);
    expect(englandAndWalesBankHolidays).toMatchObject({ jurisdiction: "england-and-wales", from: "2026-01-01", through: "2027-12-31" });
  });
});
