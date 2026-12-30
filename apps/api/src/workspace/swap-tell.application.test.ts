import { CrewContactRepository, OpenFactRepository, PlanClashRepository, QuoteRoomRepository, StockRepository, SwapTellRepository, WorkPlanError, WorkPlanRepository } from "@jobguard/db";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PracticeAccess } from "../practice-access.js";
import { FixtureReadinessAdapters } from "../readiness-adapters.js";
import { englandAndWalesBankHolidays } from "../v2-holiday-calendar.js";
import { AfternoonCheckApplication, noCompletionRecord } from "./afternoon-check.application.js";
import { SwapTellApplication } from "./swap-tell.application.js";

const job = "00000000-0000-4000-8000-0000000000aa", quoteRevisionId = "00000000-0000-4000-8000-0000000000ab";
const tiling = "00000000-0000-4000-8000-000000000001", painting = "00000000-0000-4000-8000-000000000002";
const crew = "00000000-0000-4000-8000-0000000000c1", commandId = "00000000-0000-4000-8000-0000000000d1";
const context = { tenantId: "00000000-0000-4000-8000-0000000000ee" };
const now = new Date("2026-12-10T15:00:00Z");
const task = (scopeItemId: string, key: string, trade: string, scheduledDate: string) => ({ key, scopeItemId, title: `${key} title`,
  trade, durationMinutes: 60, position: 1, dependsOn: [], materialNeeds: [], proofPoints: [], customerChoices: [],
  scheduledDate, assigneeRef: crew });
const command = { version: "v2-swap-tell.v1" as const, commandId, scopeItemId: tiling, taskKey: "tile", withScopeItemId: painting,
  withTaskKey: "skirting", quoteRevisionId, planVersion: 3 };

describe("V2-E6 apply and tell application (fake repositories)", () => {
  let apply: ReturnType<typeof vi.spyOn>;
  let replay: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    vi.spyOn(PracticeAccess.prototype, "job").mockResolvedValue({ context } as never);
    vi.spyOn(CrewContactRepository.prototype, "list").mockResolvedValue([{ crewId: crew }] as never);
    vi.spyOn(WorkPlanRepository.prototype, "readCurrent").mockResolvedValue({ jobId: job, quoteRevisionId, version: 3, scopeItems: [],
      unplanned: [], tasks: [task(tiling, "tile", "tiling", "2026-12-11"), task(painting, "skirting", "decorating", "2026-12-15")] } as never);
    vi.spyOn(OpenFactRepository.prototype, "read").mockResolvedValue([]);
    // V2-E5: no other job books this crew unless a test says so.
    vi.spyOn(PlanClashRepository.prototype, "bookedElsewhere").mockResolvedValue({ slots: [], uncheckedCrew: [] });
    vi.spyOn(QuoteRoomRepository.prototype, "roomsOf").mockResolvedValue(new Map());
    vi.spyOn(StockRepository.prototype, "read").mockResolvedValue({ jobId: job, deliveries: [], lines: [
      { scopeItemId: tiling, lineKey: "t", product: "Fictional tile", setAsidePacks: "0", receivedPacks: "4",
        availablePacks: "4", requiredPacks: "6", shortPacks: "2" } ] } as never);
    replay = vi.spyOn(SwapTellRepository.prototype, "replay").mockResolvedValue(null);
    apply = vi.spyOn(SwapTellRepository.prototype, "apply").mockImplementation(async (_c, _j, _s, plan) =>
      ({ commandId: plan.commandId, replayed: false, workday: plan.broughtForward.date, outcome: {} }) as never);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const app = () => {
    const check = new AfternoonCheckApplication({} as Pool, "session",
      new FixtureReadinessAdapters({ weather: [], holidays: [englandAndWalesBankHolidays] }), noCompletionRecord);
    return new SwapTellApplication({} as Pool, check, "session");
  };

  it("applies the check's own swap with both trades' briefs and asks about the task brought forward to tomorrow", async () => {
    await app().apply(job, command, now);
    const plan = apply.mock.calls[0]![3] as Parameters<SwapTellRepository["apply"]>[3];
    expect(plan).toMatchObject({ commandId, quoteRevisionId, planVersion: 3, trades: ["tiling", "decorating"],
      broughtForward: { scopeItemId: painting, taskKey: "skirting", title: "skirting title", date: "2026-12-11" } });
    expect(plan.edits.map(edit => [edit.scopeItemId, edit.taskKey, edit.expectedVersion, edit.changes])).toEqual([
      [painting, "skirting", 3, { scheduledDate: "2026-12-11" }], [tiling, "tile", 4, { scheduledDate: "2026-12-15" }]]);
    expect(plan.digest).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("returns a replay's stored outcome without checking the plan again or applying anything", async () => {
    replay.mockResolvedValue({ commandId, replayed: true, workday: "2026-12-11", outcome: {} } as never);
    vi.mocked(WorkPlanRepository.prototype.readCurrent).mockResolvedValue(null as never);
    await expect(app().apply(job, command, now)).resolves.toMatchObject({ replayed: true });
    expect(apply).not.toHaveBeenCalled();
  });

  it("binds the digest to the job and the whole command, and refuses a swap the check no longer proposes", async () => {
    await app().apply(job, command, now);
    await app().apply(job, { ...command, planVersion: 3 }, now);
    const digests = apply.mock.calls.map((call: unknown[]) => (call[3] as { digest: string }).digest);
    expect(digests[0]).toBe(digests[1]);
    await expect(app().apply(job, { ...command, withTaskKey: "paint" }, now)).rejects.toMatchObject({ code: "WORK_PLAN_VERSION_CONFLICT" });
    await expect(app().apply(job, { ...command, planVersion: 2 }, now)).rejects.toMatchObject({ code: "WORK_PLAN_VERSION_CONFLICT" });
    await expect(app().apply(job, { ...command, commandId: "nope" }, now)).rejects.toBeInstanceOf(WorkPlanError);
    await expect(app().apply(job, { ...command, extra: 1 } as never, now)).rejects.toBeInstanceOf(WorkPlanError);
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it("answers a retry that lost the race to its own first request with that request's record, not a conflict", async () => {
    // A finds no record; B applies the swap; A's check then sees the moved plan (version 5) and refuses it.
    replay.mockResolvedValueOnce(null).mockResolvedValueOnce({ commandId, replayed: true, workday: "2026-12-11", outcome: {} } as never);
    vi.mocked(WorkPlanRepository.prototype.readCurrent).mockResolvedValue({ jobId: job, quoteRevisionId, version: 5, scopeItems: [],
      unplanned: [], tasks: [task(tiling, "tile", "tiling", "2026-12-15"), task(painting, "skirting", "decorating", "2026-12-11")] } as never);
    await expect(app().apply(job, command, now)).resolves.toMatchObject({ replayed: true });
    expect(replay).toHaveBeenCalledTimes(2);
    expect(apply).not.toHaveBeenCalled();
    // With no record behind it, the refusal stands.
    replay.mockResolvedValue(null);
    await expect(app().apply(job, command, now)).rejects.toMatchObject({ code: "WORK_PLAN_VERSION_CONFLICT" });
  });

  it("refuses a swap the check proposed before the crew was booked elsewhere on the new day", async () => {
    await app().apply(job, command, now);
    expect(apply).toHaveBeenCalledTimes(1);
    // Another job now books this crew on the 15th, the day the tiling would move to.
    vi.mocked(PlanClashRepository.prototype.bookedElsewhere).mockResolvedValue({ slots: [`${crew}/2026-12-15`], uncheckedCrew: [] });
    await expect(app().apply(job, { ...command, commandId: "00000000-0000-4000-8000-0000000000d2" }, now))
      .rejects.toMatchObject({ code: "WORK_PLAN_VERSION_CONFLICT" });
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("is local V2 only: rehearsal or the V2 pilot", async () => {
    for (const [local, env] of [["1", "production"], ["", "pilot_no_charge"], ["", "synthetic_demo"]]) {
      vi.stubEnv("JOBGUARD_LOCAL_V2", local!); vi.stubEnv("JOBGUARD_ENV", env!);
      await expect(app().apply(job, command, now)).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
    }
    expect(replay).not.toHaveBeenCalled();
  });

  // CW-46 run area (planner 21 Dec): the pilot applies the swap but tells nobody, decided before anything is written.
  it("tells people in rehearsal, and nobody in the V2 pilot", async () => {
    await app().apply(job, command, now);
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    await app().apply(job, { ...command, commandId: "00000000-0000-4000-8000-0000000000d2" }, now);
    expect(apply.mock.calls.map((call: unknown[]) => (call[3] as { tell: boolean }).tell)).toEqual([true, false]);
  });
});
