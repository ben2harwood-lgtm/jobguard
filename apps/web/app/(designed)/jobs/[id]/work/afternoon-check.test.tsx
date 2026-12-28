import { describe, expect, it } from "vitest";
import { crewClashTag, isCheckView, isTold, noQuoteToPlan, toldLink, toldText } from "./afternoon-check";

const jobId = "00000000-0000-4000-8000-000000000001";
const scopeItemId = "00000000-0000-4000-8000-000000000010";
const view = { version: "v2-afternoon-check.v1", jobId, planVersion: 3, planMade: true, quoteRevisionId: "00000000-0000-4000-8000-0000000000ab", workday: "2026-12-11", calendar: "known",
  calendarName: "England and Wales calendar", tasks: [{ scopeItemId, taskKey: "tile", title: "Tile the floor", state: "blocked",
    reasons: ["2 packs of Fictional tile still needed"], crewClash: "no clash", swap: { withScopeItemId: scopeItemId, withTaskKey: "grout",
      withTitle: "Grout", fromDate: "2026-12-14", toDate: "2026-12-11", planVersion: 3 } }] };

describe("V2-E4 Tomorrow card", () => {
  it("CW-06: treats a job with no quote to plan from as an empty state, and every other refusal as a failure", () => {
    expect(noQuoteToPlan(404, { code: "QUOTE_REVISION_NOT_FOUND" })).toBe(true);
    expect(noQuoteToPlan(404, { code: "NOT_FOUND" })).toBe(false);
    expect(noQuoteToPlan(503, { code: "QUOTE_REVISION_NOT_FOUND" })).toBe(false);
    expect(noQuoteToPlan(503, { code: "WORK_PLAN_UNAVAILABLE" })).toBe(false);
    expect(noQuoteToPlan(404, null)).toBe(false);
  });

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
    // H1 CL-08: another job that books this crew couldn't be read.
    expect(isCheckView({ ...view, tasks: [{ ...view.tasks[0], crewClash: "unknown" }] }, jobId)).toBe(true);
    expect(crewClashTag("unknown")).toEqual(["amber", "Clash check unavailable"]);
    expect(crewClashTag("clash")).toEqual(["red", "Crew clash"]);
    expect(crewClashTag("no clash")).toEqual(["", "No crew clash"]);
    expect(isCheckView({ ...view, tasks: [{ ...view.tasks[0], crewClash: undefined }] }, jobId)).toBe(false);
    expect(isCheckView({ ...view, tasks: [{ ...view.tasks[0], state: "done", room: "Kitchen" }] }, jobId)).toBe(true);
    expect(isCheckView({ ...view, tasks: [{ ...view.tasks[0], room: 7 }] }, jobId)).toBe(false);
  });
});

describe("V2-E6 apply and tell", () => {
  const told = { commandId: "00000000-0000-4000-8000-0000000000c1", replayed: false, workday: "2026-12-11",
    outcome: { edits: [], briefs: [{ trade: "Tiling", version: 2 }], briefsLeft: 0, access: { factId: scopeItemId, requestId: scopeItemId, asked: true } } };

  it("reads only the swap-tell receipt's shape", () => {
    expect(isTold(told)).toBe(true);
    expect(isTold({ ...told, outcome: { ...told.outcome, access: {} } })).toBe(false);
    expect(isTold({ ...told, workday: 5 })).toBe(false);
    expect(isTold(null)).toBe(false);
  });

  it("says what was told, in counts, and what is left for the builder", () => {
    expect(toldText(told)).toBe("Swapped. 1 crew brief updated. The customer was asked how to get in on 11 Dec (practice catcher only).");
    expect(toldText({ ...told, outcome: { ...told.outcome, briefs: [], briefsLeft: 2, access: { asked: false } } }))
      .toBe("Swapped. 2 trades still need a brief made. The customer has no practice email, so access for 11 Dec is listed as an open question for you to chase.");
    // CW-46 run area: a pilot swap tells nobody, and says so.
    expect(toldText({ ...told, outcome: { ...told.outcome, access: { asked: false, notAsked: "sending_off" } } })).toBe(
      "Swapped. 1 crew brief updated. Sending is switched off in the pilot for now, so nobody has been told. Tell your crew and the customer yourself. Access for 11 Dec is listed as an open question.");
  });

  it("keeps the customer's practice reply link from the first apply, and nothing else", () => {
    const path = "/reply/abcdefghijklmnopqrstuvwxyz0123456789-_ABCDE";
    expect(toldLink({ ...told, replyPath: path })).toBe(path);
    expect(toldLink(told)).toBeNull();
    for (const replyPath of ["https://example.com/reply/abcdefghijklmnopqrstuvwxyz", "/reply/short", "/reply/../jobs/x?y=abcdefghijklmnop", 5])
      expect(toldLink({ ...told, replyPath })).toBeNull();
  });
});
