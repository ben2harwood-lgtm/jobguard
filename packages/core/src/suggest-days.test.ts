import { describe, expect, it } from "vitest";
import { suggestDays } from "./suggest-days.js";

const task = (id: string, position: number, durationMinutes: number, scheduledDate?: string) =>
  ({ id, position, durationMinutes, ...(scheduledDate ? { scheduledDate } : {}) });

describe("CW-23 suggestDays", () => {
  it("lands 4 hours, 1 day and 2 days from a Tuesday on the right working days and skips the weekend", () => {
    // Tue 5 Jan 2027. 4 hours on Tuesday; a day does not fit in the half day left, so Wednesday;
    // two days take Thursday and Friday, so the next task starts on Monday.
    const days = suggestDays({ startDate: "2027-01-05", tasks: [
      task("a", 1, 240), task("b", 2, 480), task("c", 3, 960), task("d", 4, 60),
    ] });
    expect(days).toEqual([
      { id: "a", date: "2027-01-05" }, { id: "b", date: "2027-01-06" },
      { id: "c", date: "2027-01-07" }, { id: "d", date: "2027-01-11" },
    ]);
  });

  it("puts short tasks on the same day while they fit", () => {
    const days = suggestDays({ startDate: "2027-01-05", tasks: [task("a", 1, 240), task("b", 2, 240), task("c", 3, 60)] });
    expect(days.map(day => day.date)).toEqual(["2027-01-05", "2027-01-05", "2027-01-06"]);
  });

  it("follows plan order, not the order the tasks arrive in", () => {
    const days = suggestDays({ startDate: "2027-01-05", tasks: [task("second", 2, 480), task("first", 1, 480)] });
    expect(days).toEqual([{ id: "first", date: "2027-01-05" }, { id: "second", date: "2027-01-06" }]);
  });

  it("moves a weekend start to Monday and skips bank holidays", () => {
    const days = suggestDays({ startDate: "2027-12-25", holidays: ["2027-12-27", "2027-12-28"],
      tasks: [task("a", 1, 480), task("b", 2, 480)] });
    expect(days.map(day => day.date)).toEqual(["2027-12-29", "2027-12-30"]);
  });

  it("keeps the days the builder already set and only fills the empty ones", () => {
    const days = suggestDays({ startDate: "2027-01-05", tasks: [task("set", 1, 480, "2027-02-01"), task("open", 2, 240)] });
    expect(days).toEqual([{ id: "open", date: "2027-01-05" }]);
  });

  it("uses the firm's working days when given", () => {
    const days = suggestDays({ startDate: "2027-01-08", workingWeekdays: [1, 2, 3, 4, 5, 6],
      tasks: [task("a", 1, 480), task("b", 2, 480)] });
    expect(days.map(day => day.date)).toEqual(["2027-01-08", "2027-01-09"]);
  });

  it("stops at the three-year horizon instead of running on for a huge task", () => {
    const days = suggestDays({ startDate: "2027-01-05", tasks: [task("huge", 1, 2_147_483_647), task("after", 2, 60)] });
    expect(days).toEqual([{ id: "huge", date: "2027-01-05" }]);
  });

  it("refuses a date that is not a real day", () => {
    expect(() => suggestDays({ startDate: "2027-02-30", tasks: [] })).toThrow("INVALID_SUGGEST_DATE");
    expect(() => suggestDays({ startDate: "05/01/2027", tasks: [] })).toThrow("INVALID_SUGGEST_DATE");
  });
});
