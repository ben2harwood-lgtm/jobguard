import { describe, expect, it } from "vitest";
import { afternoonCheck, type AfternoonCheckFact, type AfternoonCheckInput, type AfternoonCheckTask } from "./afternoon-check.js";

const A = "00000000-0000-4000-8000-00000000000a", B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";
const crew = "00000000-0000-4000-8000-0000000000c1", other = "00000000-0000-4000-8000-0000000000c2";
const task = (scopeItemId: string, taskKey: string, scheduledDate: string | null, changes: Partial<AfternoonCheckTask> = {}): AfternoonCheckTask => ({
  scopeItemId, taskKey, title: `${taskKey} title`, scheduledDate, dependsOn: [], crewRef: crew, crewNamed: false, materialNeeds: [], ...changes });
const fact = (changes: Partial<AfternoonCheckFact>): AfternoonCheckFact => ({
  kind: "merchant_delivery_date", status: "open", scopeItemId: A, taskKey: "tile", label: "Fictional tiles", answer: null, ...changes });
// Thursday 10 Dec 2026, so the next workday is Friday 11 Dec.
const input = (changes: Partial<AfternoonCheckInput> = {}): AfternoonCheckInput => ({
  version: "afternoon-check-input.v1", tenantId: "t", jobId: "j", today: "2026-12-10", evaluatedAt: "2026-12-10T15:00:00Z",
  planVersion: 4, calendar: { state: "known", jurisdiction: "england-and-wales", holidays: ["2026-12-25", "2026-12-28"],
    from: "2026-01-01", through: "2027-12-31" },
  tasks: [task(A, "tile", "2026-12-11")], completed: {}, materials: [], facts: [], bookedElsewhere: [], ...changes });
const only = (value: ReturnType<typeof afternoonCheck>) => value.tasks[0]!;

describe("V2-E4 afternoon check", () => {
  it("calls a task with every input known and fine ready, and names the calendar", () => {
    const view = afternoonCheck(input({ materials: [{ scopeItemId: A, product: "Fictional tile", requiredPacks: "6", availablePacks: "6" }] }));
    expect(view).toMatchObject({ workday: "2026-12-11", calendar: "known", calendarName: "England and Wales calendar", planVersion: 4 });
    expect(only(view)).toEqual({ scopeItemId: A, taskKey: "tile", title: "tile title", state: "ready", reasons: [], crewClash: "no clash" });
  });
  it("only checks tasks planned for the next workday", () => {
    const view = afternoonCheck(input({ tasks: [task(A, "tile", "2026-12-11"), task(B, "paint", "2026-12-14"), task(C, "x", null)] }));
    expect(view.tasks.map(row => row.taskKey)).toEqual(["tile"]);
  });
  it("blocks on a predecessor planned for the workday or later, or with no date", () => {
    for (const [date, reason] of [["2026-12-11", "prep title is planned for 2026-12-11"], ["2026-12-14", "prep title is planned for 2026-12-14"],
      [null, "prep title has no date yet"]] as const) {
      const row = only(afternoonCheck(input({ tasks: [task(A, "tile", "2026-12-11", { dependsOn: [{ scopeItemId: B, taskKey: "prep" }] }),
        task(B, "prep", date)] })));
      expect(row).toMatchObject({ state: "blocked", reasons: [reason] });
    }
  });
  it("waits on an earlier predecessor with no done record, and is ready once it is recorded done", () => {
    const tasks = [task(A, "tile", "2026-12-11", { dependsOn: [{ scopeItemId: B, taskKey: "prep" }] }), task(B, "prep", "2026-12-09")];
    expect(only(afternoonCheck(input({ tasks })))).toMatchObject({ state: "waiting", reasons: ["Not recorded as done yet: prep title"] });
    expect(only(afternoonCheck(input({ tasks, completed: { [`${B}/prep`]: true } })))).toMatchObject({ state: "ready" });
    expect(only(afternoonCheck(input({ tasks, completed: { [`${B}/prep`]: false } })))).toMatchObject({ state: "blocked", reasons: ["prep title is not done"] });
  });
  it("blocks on a stock shortfall and waits on a pack count not worked out", () => {
    expect(only(afternoonCheck(input({ materials: [{ scopeItemId: A, product: "Fictional tile", requiredPacks: "6", availablePacks: "4" }] }))))
      .toMatchObject({ state: "blocked", reasons: ["2 packs of Fictional tile still needed"] });
    expect(only(afternoonCheck(input({ materials: [{ scopeItemId: A, product: null, requiredPacks: null, availablePacks: "0" }] }))))
      .toMatchObject({ state: "waiting", reasons: ["Pack count not worked out yet for a material"] });
    expect(only(afternoonCheck(input({ materials: [{ scopeItemId: B, product: "Other", requiredPacks: "6", availablePacks: "0" }] }))).state).toBe("ready");
  });
  it("blocks with no assignee and accepts named free-text crew", () => {
    expect(only(afternoonCheck(input({ tasks: [task(A, "tile", "2026-12-11", { crewRef: null })] }))))
      .toMatchObject({ state: "blocked", reasons: ["No crew assigned"] });
    expect(only(afternoonCheck(input({ tasks: [task(A, "tile", "2026-12-11", { crewRef: null, crewNamed: true })] }))).state).toBe("ready");
  });
  it.each([
    ["merchant_delivery_date", "Waiting for a delivery date: Fictional tiles"],
    ["crew_availability", "Waiting to hear crew availability: Fictional tiles"],
    ["access", "Waiting to confirm access: Fictional tiles"],
    ["customer_choice", "Waiting for a customer choice: Fictional tiles"],
  ] as const)("an open %s fact makes the task waiting", (kind, reason) => {
    expect(only(afternoonCheck(input({ facts: [fact({ kind })] })))).toMatchObject({ state: "waiting", reasons: [reason] });
  });
  it("applies a scope-item fact to every task of that item, and never another item's fact", () => {
    expect(only(afternoonCheck(input({ facts: [fact({ taskKey: null })] }))).state).toBe("waiting");
    expect(only(afternoonCheck(input({ facts: [fact({ scopeItemId: B })] }))).state).toBe("ready");
    expect(only(afternoonCheck(input({ facts: [fact({ taskKey: "other" })] }))).state).toBe("ready");
  });
  it("applies a job-wide fact (no scope item) to every task, and an open one stops a swap partner being ready", () => {
    const access = fact({ kind: "access", scopeItemId: null, taskKey: null, label: "Who lets the crew in?" });
    expect(only(afternoonCheck(input({ facts: [access] })))).toMatchObject({ state: "waiting",
      reasons: ["Waiting to confirm access: Who lets the crew in?"] });
    const view = afternoonCheck(input({ facts: [access],
      materials: [{ scopeItemId: A, product: "Fictional tile", requiredPacks: "6", availablePacks: "0" }],
      tasks: [task(A, "tile", "2026-12-11"), task(C, "skirting", "2026-12-14")] }));
    expect(only(view).swap).toBeUndefined();
    expect(only(afternoonCheck(input({ facts: [{ ...access, status: "answered", answer: {} }] }))).state).toBe("ready");
  });
  it("waits on a material-using task whose scope item has no material lines, and never offers it as a partner", () => {
    expect(only(afternoonCheck(input({ tasks: [task(A, "tile", "2026-12-11", { materialNeeds: ["Primer"] })] }))))
      .toMatchObject({ state: "waiting", reasons: ["Materials not listed yet: Primer"] });
    expect(only(afternoonCheck(input({ tasks: [task(A, "tile", "2026-12-11", { materialNeeds: ["Primer"] })],
      materials: [{ scopeItemId: A, product: "Fictional tile", requiredPacks: "6", availablePacks: "6" }] }))).state).toBe("ready");
    const view = afternoonCheck(input({ materials: [{ scopeItemId: A, product: "Fictional tile", requiredPacks: "6", availablePacks: "0" }],
      tasks: [task(A, "tile", "2026-12-11"), task(C, "skirting", "2026-12-14", { materialNeeds: ["Skirting board"] })] }));
    expect(only(view).swap).toBeUndefined();
  });
  it("holds a task on a fact marked out of date, which can still be answered, and stops it being a partner", () => {
    expect(only(afternoonCheck(input({ facts: [fact({ kind: "access", status: "out_of_date" })] }))))
      .toMatchObject({ state: "waiting", reasons: ["Waiting to confirm access: Fictional tiles (marked out of date)"] });
    const view = afternoonCheck(input({ materials: [{ scopeItemId: A, product: "Fictional tile", requiredPacks: "6", availablePacks: "0" }],
      tasks: [task(A, "tile", "2026-12-11"), task(C, "skirting", "2026-12-14")],
      facts: [fact({ kind: "crew_availability", status: "out_of_date", scopeItemId: C, taskKey: "skirting" })] }));
    expect(only(view).swap).toBeUndefined();
  });
  it("ignores answered yes and cancelled facts", () => {
    expect(only(afternoonCheck(input({ facts: [fact({ status: "cancelled" })] }))).state).toBe("ready");
    expect(only(afternoonCheck(input({ facts: [fact({ status: "answered", answer: { deliveryDate: "2026-12-11" } }),
      fact({ kind: "crew_availability", status: "answered", answer: { available: true } })] }))).state).toBe("ready");
  });
  it("blocks on an answered no: crew unavailable, or a delivery after the workday", () => {
    expect(only(afternoonCheck(input({ facts: [fact({ kind: "crew_availability", status: "answered", answer: { available: false } })] }))))
      .toMatchObject({ state: "blocked", reasons: ["Crew not available: Fictional tiles"] });
    expect(only(afternoonCheck(input({ facts: [fact({ status: "answered", answer: { deliveryDate: "2026-12-14" } })] }))))
      .toMatchObject({ state: "blocked", reasons: ["Delivery due 2026-12-14: Fictional tiles"] });
  });
  it("lets blocked win the badge while showing both reasons", () => {
    const row = only(afternoonCheck(input({ facts: [fact({})],
      materials: [{ scopeItemId: A, product: "Fictional tile", requiredPacks: "6", availablePacks: "5" }] })));
    expect(row).toMatchObject({ state: "blocked",
      reasons: ["1 pack of Fictional tile still needed", "Waiting for a delivery date: Fictional tiles"] });
  });
  it("makes every task waiting when the calendar is unknown, stale or out of range, and never ready", () => {
    for (const calendar of [{ state: "unknown" as const },
      { state: "known" as const, jurisdiction: "england-and-wales" as const, holidays: [], from: "2025-01-01", through: "2026-12-10" }]) {
      const view = afternoonCheck(input({ calendar }));
      expect(view).toMatchObject({ calendar: "unknown", calendarName: null, workday: "2026-12-11" });
      expect(only(view)).toMatchObject({ state: "waiting", reasons: ["Workday calendar unknown"] });
      expect(only(view).swap).toBeUndefined();
    }
  });
  it("skips the weekend and bank holidays to find the next workday", () => {
    expect(afternoonCheck(input({ today: "2026-12-11" })).workday).toBe("2026-12-14");
    expect(afternoonCheck(input({ today: "2026-12-24" })).workday).toBe("2026-12-29");
  });
  describe("crew booked on another job (V2-E5)", () => {
    it.each([false, true])("CL-03: says unknown without a crew record (free-text name: %s)", crewNamed => {
      const row = only(afternoonCheck(input({
        tasks: [task(A, "tile", "2026-12-11", { crewRef: null, crewNamed })],
        bookedElsewhere: [`${crew}/2026-12-11`],
      })));
      expect(row.crewClash).toBe("unknown");
      expect(row.state).toBe(crewNamed ? "ready" : "blocked");
      expect(row.reasons).toEqual(crewNamed ? [] : ["No crew assigned"]);
      expect(row.swap).toBeUndefined();
    });
    it("says clash and blocks when the task's crew record is booked elsewhere on the workday, and nothing else", () => {
      const row = only(afternoonCheck(input({ bookedElsewhere: [`${crew}/2026-12-11`] })));
      expect(row).toEqual({ scopeItemId: A, taskKey: "tile", title: "tile title", state: "blocked",
        reasons: ["Crew booked on another job that day"], crewClash: "clash" });
      expect(JSON.stringify(row)).not.toMatch(/job_|jobId/u);
    });
    it("says no clash for another day or another crew record, and unknown for free-text crew", () => {
      expect(only(afternoonCheck(input({ bookedElsewhere: [`${crew}/2026-12-14`, `${other}/2026-12-11`] }))))
        .toMatchObject({ state: "ready", crewClash: "no clash" });
      expect(only(afternoonCheck(input({ tasks: [task(A, "tile", "2026-12-11", { crewRef: null, crewNamed: true })],
        bookedElsewhere: [`${crew}/2026-12-11`] })))).toMatchObject({ state: "ready", crewClash: "unknown" });
    });
    // H1 CL-08: another job's plan couldn't be read. Only its crew records' tasks say "unknown"; nothing is blocked.
    it("says unknown, not no clash, only for a crew record whose other bookings couldn't be read", () => {
      expect(only(afternoonCheck(input({ uncheckedCrew: [crew] })))).toMatchObject({ state: "ready", crewClash: "unknown", reasons: [] });
      expect(only(afternoonCheck(input({ uncheckedCrew: [other] })))).toMatchObject({ state: "ready", crewClash: "no clash" });
      // A known clash still says clash.
      expect(only(afternoonCheck(input({ uncheckedCrew: [crew], bookedElsewhere: [`${crew}/2026-12-11`] }))))
        .toMatchObject({ state: "blocked", crewClash: "clash" });
      expect(only(afternoonCheck(input({ tasks: [task(A, "tile", "2026-12-11", { crewRef: null, crewNamed: true })],
        uncheckedCrew: [crew] })))).toMatchObject({ crewClash: "unknown" });
    });
    it("offers no swap that would move the task onto a day its crew is booked elsewhere", () => {
      const shortfall = [{ scopeItemId: A, product: "Fictional tile", requiredPacks: "6", availablePacks: "0" }];
      const tasks = [task(A, "tile", "2026-12-11"), task(C, "skirting", "2026-12-14")];
      expect(only(afternoonCheck(input({ materials: shortfall, tasks }))).swap).toMatchObject({ withTaskKey: "skirting" });
      expect(only(afternoonCheck(input({ materials: shortfall, tasks, bookedElsewhere: [`${crew}/2026-12-14`] }))).swap).toBeUndefined();
      // A clash on the workday itself can't be fixed by bringing the same crew's other task forward.
      expect(only(afternoonCheck(input({ tasks, bookedElsewhere: [`${crew}/2026-12-11`] }))).swap).toBeUndefined();
    });
  });
  describe("proposed swap", () => {
    const blocked = task(A, "tile", "2026-12-11");
    const shortfall = [{ scopeItemId: A, product: "Fictional tile", requiredPacks: "6", availablePacks: "0" }];
    it("proposes one later, ready, same-crew task", () => {
      const view = afternoonCheck(input({ materials: shortfall,
        tasks: [blocked, task(B, "paint", "2026-12-15"), task(C, "skirting", "2026-12-14")] }));
      expect(only(view).swap).toEqual({ withScopeItemId: C, withTaskKey: "skirting", withTitle: "skirting title", fromDate: "2026-12-14",
        toDate: "2026-12-11", planVersion: 4 });
    });
    it("never proposes another crew, a free-text crew, an earlier task or one that is not ready", () => {
      const candidates = [task(B, "paint", "2026-12-15", { crewRef: other }), task(C, "free", "2026-12-15", { crewRef: null, crewNamed: true }),
        task(B, "earlier", "2026-12-10"), task(C, "waits", "2026-12-15")];
      const view = afternoonCheck(input({ materials: shortfall, tasks: [blocked, ...candidates],
        facts: [fact({ scopeItemId: C, taskKey: "waits" })] }));
      expect(only(view).swap).toBeUndefined();
    });
    it("never proposes a task that depends on the blocked one, or whose own predecessor is not done", () => {
      const view = afternoonCheck(input({ materials: shortfall, tasks: [blocked,
        task(B, "after", "2026-12-14", { dependsOn: [{ scopeItemId: A, taskKey: "tile" }] }),
        task(C, "needs", "2026-12-14", { dependsOn: [{ scopeItemId: B, taskKey: "prep" }] }), task(B, "prep", "2026-12-09")] }));
      expect(only(view).swap).toBeUndefined();
    });
    it("never moves the blocked task to or past a task that depends on it, on any crew or through another task", () => {
      const partner = task(B, "paint", "2026-12-16");
      for (const dependent of [
        task(C, "after", "2026-12-14", { dependsOn: [{ scopeItemId: A, taskKey: "tile" }], crewRef: other }),
        task(C, "after", "2026-12-14", { dependsOn: [{ scopeItemId: A, taskKey: "tile" }] }),
        task(C, "after", "2026-12-16", { dependsOn: [{ scopeItemId: A, taskKey: "tile" }], crewRef: other }),
      ]) {
        const view = afternoonCheck(input({ materials: shortfall, tasks: [blocked, dependent, partner] }));
        expect(only(view).swap).toBeUndefined();
      }
      const chain = [task(C, "middle", "2026-12-21", { dependsOn: [{ scopeItemId: A, taskKey: "tile" }], crewRef: other }),
        task(C, "last", "2026-12-15", { dependsOn: [{ scopeItemId: C, taskKey: "middle" }], crewRef: other })];
      expect(only(afternoonCheck(input({ materials: shortfall, tasks: [blocked, ...chain, partner] }))).swap).toBeUndefined();
    });
    it("still proposes the swap when every dated dependent of the blocked task stays after the partner's date", () => {
      for (const date of ["2026-12-16", null]) {
        const view = afternoonCheck(input({ materials: shortfall, tasks: [blocked, task(B, "paint", "2026-12-14"),
          task(C, "after", date, { dependsOn: [{ scopeItemId: A, taskKey: "tile" }], crewRef: other })] }));
        expect(only(view).swap).toMatchObject({ withTaskKey: "paint", fromDate: "2026-12-14", toDate: "2026-12-11" });
      }
    });
    it("proposes nothing when the blocked task's crew is unknown or free text", () => {
      for (const changes of [{ crewRef: null }, { crewRef: null, crewNamed: true }]) {
        const view = afternoonCheck(input({ materials: shortfall,
          tasks: [task(A, "tile", "2026-12-11", changes), task(C, "skirting", "2026-12-14", { crewRef: null, crewNamed: true })] }));
        expect(only(view).swap).toBeUndefined();
      }
    });
  });
});

describe("V2-F1 follow-up: each task's own progress, and its room", () => {
  const shortfall = [{ scopeItemId: A, product: "Fictional tile", requiredPacks: "6", availablePacks: "0" }];
  const tasks = [task(A, "tile", "2026-12-11"), task(C, "skirting", "2026-12-14")];
  it("shows a task already recorded Done as done, with nothing to fix and no swap", () => {
    const row = only(afternoonCheck(input({ materials: shortfall, tasks, completed: { [`${A}/tile`]: true } })));
    expect(row).toEqual({ scopeItemId: A, taskKey: "tile", title: "tile title", state: "done", reasons: ["Already recorded as done"],
      crewClash: "no clash" });
  });
  it("blocks a task recorded Blocked on site, even when everything else is fine, until it is recorded Done", () => {
    expect(only(afternoonCheck(input({ completed: { [`${A}/tile`]: false } }))))
      .toMatchObject({ state: "blocked", reasons: ["Recorded as blocked on site"] });
    expect(only(afternoonCheck(input({ completed: { [`${A}/tile`]: true } }))).state).toBe("done");
    // No record, or a later Changed (which leaves the task out of the record), is judged on its inputs again.
    expect(only(afternoonCheck(input({ completed: {} }))).state).toBe("ready");
  });
  it("never offers a partner already recorded Done, nor one recorded Blocked", () => {
    expect(only(afternoonCheck(input({ materials: shortfall, tasks }))).swap).toMatchObject({ withTaskKey: "skirting" });
    expect(only(afternoonCheck(input({ materials: shortfall, tasks, completed: { [`${C}/skirting`]: true } }))).swap).toBeUndefined();
    expect(only(afternoonCheck(input({ materials: shortfall, tasks, completed: { [`${C}/skirting`]: false } }))).swap).toBeUndefined();
  });
  it("still offers a swap for a task blocked only by its own Blocked record", () => {
    const row = only(afternoonCheck(input({ tasks, completed: { [`${A}/tile`]: false } })));
    expect(row).toMatchObject({ state: "blocked", swap: { withTaskKey: "skirting", fromDate: "2026-12-14", toDate: "2026-12-11" } });
  });
  it("labels a row with its quote room when there is one, and changes nothing else", () => {
    const plain = only(afternoonCheck(input()));
    const roomed = only(afternoonCheck(input({ tasks: [task(A, "tile", "2026-12-11", { room: "Kitchen" })] })));
    expect(roomed).toEqual({ ...plain, room: "Kitchen" });
    expect(only(afternoonCheck(input({ tasks: [task(A, "tile", "2026-12-11", { room: null })] })))).toEqual(plain);
  });
});

