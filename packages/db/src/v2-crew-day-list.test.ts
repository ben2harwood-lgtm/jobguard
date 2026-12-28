import { describe, expect, it } from "vitest";
import { crewDayListMessage, planCrewDayLists, type CrewDayListBrief, type CrewDayListPlannedTask } from "./v2-crew-day-list-repository.js";
import { v2CatcherAddress } from "./v2-local-catcher.js";

const tia = "00000000-0000-4000-8000-0000000000c1", sam = "00000000-0000-4000-8000-0000000000c2";
const stranger = "00000000-0000-4000-8000-0000000000c9";
const task = (title: string, visit: string | null, ownerRef?: string) => ({ position: 1, scopeItemId: "s", taskKey: title,
  title, scope: { quantity: null, unit: null }, durationMinutes: 90, visit, owner: null, ...ownerRef && { ownerRef },
  proofNeeded: ["Photo of the finished work"] });
const brief = (trade: string, tasks: ReturnType<typeof task>[], current = true): CrewDayListBrief => ({ trade, current,
  content: { version: "v2-crew-brief.v4", trade, quoteRevisionId: "q", accessWindow: "Mon-Fri 08:00-17:00", tasks, photos: [], proofNeeded: [] } });
const planned = (title: string, trade: string, crewId: string): CrewDayListPlannedTask => ({ scopeItemId: "s", taskKey: title, trade, crewId });
const crew = [tia, sam].map(crewId => ({ crewId, displayName: crewId, phone: "07700900042", email: null }));

describe("V2-E8 crew day lists", () => {
  it("lists each firm crew record's briefed tasks on the workday only, across trades", () => {
    const lists = planCrewDayLists([brief("Tiler", [task("Tile", "2026-12-11", tia), task("Grout", "2026-12-14", tia)]),
      brief("Decorator", [task("Paint", "2026-12-11", tia), task("Prep", "2026-12-11", sam), task("Typed", "2026-12-11")])], crew, "2026-12-11",
      [planned("Tile", "Tiler", tia), planned("Paint", "Decorator", tia), planned("Prep", "Decorator", sam)]);
    expect(lists.map(list => [list.crewId, list.tasks.map(item => item.title), list.current, list.taskCount]))
      .toEqual([[tia, ["Tile", "Paint"], true, 2], [sam, ["Prep"], true, 1]]);
  });
  it("holds a crew whose briefs miss a task the plan now gives them tomorrow, or who has no brief at all", () => {
    const lists = planCrewDayLists([brief("Tiler", [task("Tile", "2026-12-11", tia)])], crew, "2026-12-11",
      [planned("Tile", "Tiler", tia), planned("Grout", "Tiler", tia), planned("Prep", "Decorator", sam), planned("Odd", "Tiler", stranger)]);
    expect(lists.map(list => [list.crewId, list.tasks.length, list.current, list.taskCount]))
      .toEqual([[tia, 1, false, 2], [sam, 0, false, 1]]);
  });
  it("leaves out a crew ref that is not the firm's crew record, and marks a list held by a stale brief", () => {
    const lists = planCrewDayLists([brief("Tiler", [task("Tile", "2026-12-11", stranger)]),
      brief("Decorator", [task("Paint", "2026-12-11", tia)], false), { trade: "Joiner", current: false, content: null }], crew, "2026-12-11",
      [planned("Paint", "Decorator", tia), planned("Tile", "Tiler", stranger)]);
    expect(lists.map(list => [list.crewId, list.current])).toEqual([[tia, false]]);
  });
  it("ignores a brief left behind when the task moved to another trade, crew or day: the new brief alone makes the list", () => {
    // Tomorrow's only task was the tiler's; it is now the decorator's. The old tiling brief is stale and still names it.
    const old = brief("Tiler", [task("Tile", "2026-12-11", tia)], false);
    const fresh = brief("Decorator", [{ ...task("Tile", "2026-12-11", tia) }]);
    const [list, ...rest] = planCrewDayLists([fresh, old], crew, "2026-12-11", [planned("Tile", "Decorator", tia)]);
    expect(rest).toEqual([]);
    expect([list!.crewId, list!.tasks.map(item => item.trade), list!.current, list!.taskCount]).toEqual([tia, ["Decorator"], true, 1]);
    // Moved to another crew, or to another day: the old brief's task isn't counted for anyone.
    expect(planCrewDayLists([old], crew, "2026-12-11", [planned("Tile", "Tiler", sam)])
      .map(item => [item.crewId, item.tasks.length, item.current])).toEqual([[sam, 0, false]]);
    expect(planCrewDayLists([old], crew, "2026-12-11", [])).toEqual([]);
  });
  it("writes only the briefed tasks: no price, value or crew phone", () => {
    const [list] = planCrewDayLists([brief("Tiler", [task("Tile the splashback", "2026-12-11", tia)])], crew, "2026-12-11",
      [planned("Tile the splashback", "Tiler", tia)]);
    const message = crewDayListMessage("2026-12-11", list!.tasks);
    expect(message).toBe(["Practice sandbox — synthetic data; nothing is sent or charged", "Your list for Friday 11 December 2026",
      "1. Tile the splashback (Tiler, 90 min)", "   Access: Mon-Fri 08:00-17:00", "   Photos needed: Photo of the finished work"].join("\n"));
    expect(message).not.toMatch(/£|pence|07700/u);
  });
  it("sends only to a practice catcher address: the email if it is one, else the phone", () => {
    expect(v2CatcherAddress("tiler@jobguard-v2.invalid", "07700900321")).toBe("tiler@jobguard-v2.invalid");
    expect(v2CatcherAddress("someone@else.invalid", "07700900042")).toBe("+447700900042");
    expect(v2CatcherAddress(null, "07700900321")).toBeNull();
    expect(v2CatcherAddress("someone@else.invalid", "01632960123")).toBeNull();
  });
});
