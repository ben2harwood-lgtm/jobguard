import { CrewBriefRepository, CrewContactRepository, CrewDayListRepository, WorkPlanRepository } from "@jobguard/db";
import type { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PracticeAccess } from "../practice-access.js";
import { AfternoonCheckApplication } from "./afternoon-check.application.js";
import { CrewDayListApplication } from "./crew-day-list.application.js";

const job = "00000000-0000-4000-8000-0000000000aa", tia = "00000000-0000-4000-8000-0000000000c1";
const sam = "00000000-0000-4000-8000-0000000000c2";
const context = { tenantId: "00000000-0000-4000-8000-0000000000ee" };
// Thursday 10 Dec 2026 in London: before 6pm, and from 6pm.
const afternoon = new Date("2026-12-10T15:00:00Z"), evening = new Date("2026-12-10T18:00:00Z");
const task = (title: string, ownerRef: string) => ({ position: 1, scopeItemId: "s", taskKey: title, title,
  scope: { quantity: null, unit: null }, durationMinutes: 60, visit: "2026-12-11", owner: null, ownerRef, proofNeeded: [] });
// A plan task: same scope item, key and stored trade as the brief's task.
const planned = (key: string, assigneeRef: string, scheduledDate = "2026-12-11") => ({ scopeItemId: "s", key, trade: "tiler",
  assigneeRef, scheduledDate });
const brief = (current = true) => ({ trade: "tiler", version: 1, current, content: { version: "v2-crew-brief.v4", trade: "Tiler",
  quoteRevisionId: "q", accessWindow: "Mon-Fri 08:00-17:00", tasks: [task("Tile", tia), task("Prep", sam)], photos: [], proofNeeded: [] } });

describe("V2-E8 crew day list application (fake repositories)", () => {
  let send: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    vi.spyOn(PracticeAccess.prototype, "job").mockResolvedValue({ context } as never);
    vi.spyOn(AfternoonCheckApplication.prototype, "read").mockResolvedValue({ workday: "2026-12-11", calendar: "known" } as never);
    vi.spyOn(CrewBriefRepository.prototype, "read").mockResolvedValue([brief()] as never);
    vi.spyOn(CrewContactRepository.prototype, "list").mockResolvedValue([
      { crewId: tia, displayName: "Tia Fictional", phone: "07700900321", email: "tiler@jobguard-v2.invalid" },
      { crewId: sam, displayName: "Sam Fictional", phone: "07700900322", email: null }] as never);
    vi.spyOn(CrewDayListRepository.prototype, "sent").mockResolvedValue(new Map());
    send = vi.spyOn(CrewDayListRepository.prototype, "send").mockResolvedValue([]);
    vi.spyOn(WorkPlanRepository.prototype, "readCurrent").mockResolvedValue({ tasks: [
      planned("Tile", tia), planned("Prep", sam), planned("Grout", tia, "2026-12-14")] } as never);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const app = () => new CrewDayListApplication({} as Pool, "session");

  it("shows each crew's list state, and that lists are not due before 6pm", async () => {
    const view = await app().read(job, afternoon);
    expect(view).toMatchObject({ version: "v2-crew-day-lists.v1", jobId: job, workday: "2026-12-11", due: false });
    expect(view.crews.map(crew => [crew.displayName, crew.taskCount, crew.state])).toEqual([
      ["Tia Fictional", 1, "ready"], ["Sam Fictional", 1, "no_practice_address"]]);
  });
  it("refuses to send before 6pm, or without a known workday, and sends nothing", async () => {
    await expect(app().send(job, afternoon)).rejects.toMatchObject({ code: "CREW_LIST_TOO_EARLY" });
    vi.mocked(AfternoonCheckApplication.prototype.read).mockResolvedValue({ workday: "2026-12-11", calendar: "unknown" } as never);
    await expect(app().send(job, evening)).rejects.toMatchObject({ code: "CREW_LIST_WORKDAY_UNKNOWN" });
    expect(send).not.toHaveBeenCalled();
  });
  it("from 6pm sends only ready lists, to the catcher address, and never a sent one again", async () => {
    await app().send(job, evening);
    expect(send).toHaveBeenCalledWith(context, job, "session", "2026-12-11",
      [{ crewId: tia, recipient: "tiler@jobguard-v2.invalid", message: expect.stringContaining("1. Tile (Tiler, 1 h)") }]);
    vi.mocked(CrewDayListRepository.prototype.sent).mockResolvedValue(new Map([[tia, "2026-12-10T18:00:00.000Z"]]));
    send.mockClear();
    const view = await app().send(job, evening);
    expect(send).toHaveBeenCalledWith(context, job, "session", "2026-12-11", []);
    expect(view.crews[0]).toMatchObject({ state: "sent", sentAt: "2026-12-10T18:00:00.000Z" });
  });
  it("holds a list whose brief is out of date", async () => {
    vi.mocked(CrewBriefRepository.prototype.read).mockResolvedValue([brief(false)] as never);
    expect((await app().read(job, evening)).crews.map(crew => crew.state)).toEqual(["brief_out_of_date", "brief_out_of_date"]);
    await app().send(job, evening);
    expect(send).toHaveBeenCalledWith(context, job, "session", "2026-12-11", []);
  });
  it("holds a crew the plan gives a task tomorrow that no brief holds yet", async () => {
    vi.mocked(WorkPlanRepository.prototype.readCurrent).mockResolvedValue({ tasks: [planned("Tile", tia),
      planned("Seal", tia), planned("Prep", sam)] } as never);
    expect((await app().read(job, evening)).crews.map(crew => [crew.displayName, crew.taskCount, crew.state]))
      .toEqual([["Tia Fictional", 2, "brief_out_of_date"], ["Sam Fictional", 1, "no_practice_address"]]);
  });
  it("needs a session to send, and is local V2 only", async () => {
    await expect(new CrewDayListApplication({} as Pool).send(job, evening)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
    await expect(app().read(job, evening)).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
  });
  // CW-46 run area: crew lists stay off in the V2 pilot (Ben), refused before anything is read or written.
  it("reads in the V2 pilot but never sends there", async () => {
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    expect((await app().read(job, evening)).crews).toHaveLength(2);
    await expect(app().send(job, evening)).rejects.toMatchObject({ code: "CREW_LIST_SENDING_OFF" });
    expect(send).not.toHaveBeenCalled();
  });
});
