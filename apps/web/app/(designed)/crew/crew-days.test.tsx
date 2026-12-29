import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CrewPicker } from "../jobs/[id]/work/work-plan";
import { AVAILABILITY_PATH, AvailabilitySaveError, availabilityCommand, availabilityRefusal, availabilitySummary,
  saveAvailability, withPendingDayOff } from "./crew-availability";
import { CREW_PATH, CrewContext, CrewStore, awayOn, type CrewContact } from "./crew-contacts";
import { IMPORT_MAX_CHARS, IMPORT_PATH, ImportError, ImportRows, fileImport, importRefusals, sendImport, tooLongMessage,
  type ImportResult } from "./crew-import";
import { CrewList } from "./crew-screen";

const jordan: CrewContact = { crewId: "00000000-0000-4000-8000-000000000021", revision: 1, displayName: "Jordan Fictional",
  trade: "Electrician", phone: "07700900123", email: null };
const weekdays = { crewId: jordan.crewId, revision: 1, workingDays: [1, 2, 3, 4, 5], daysOff: ["2027-01-05"] };
const request = vi.fn<typeof fetch>();
let store: CrewStore;
const show = (node: React.ReactNode) => renderToStaticMarkup(<CrewContext.Provider value={store}>{node}</CrewContext.Provider>);

beforeEach(() => { request.mockReset(); vi.stubGlobal("fetch", request); vi.stubGlobal("React", React); store = new CrewStore(request); });
afterEach(() => vi.unstubAllGlobals());

describe("V2-DF-3 crew working days and days off", () => {
  it("saves a day off that was picked but not added yet, instead of dropping it", () => {
    const draft = { workingDays: [1, 2, 3, 4, 5], daysOff: ["2027-01-08"] };
    expect(withPendingDayOff(draft, "2027-01-05")).toEqual({ workingDays: [1, 2, 3, 4, 5], daysOff: ["2027-01-05", "2027-01-08"] });
    expect(withPendingDayOff(draft, "")).toBe(draft);
    expect(withPendingDayOff(draft, "2027-01-08")).toBe(draft);
    expect(withPendingDayOff(draft, "5 Jan")).toBe(draft);
  });

  it("says why someone is away on a day, and never when nothing is set", () => {
    expect(awayOn(weekdays, "2027-01-04")).toBeNull();
    expect(awayOn(weekdays, "2027-01-05")).toBe("day_off");
    expect(awayOn(weekdays, "2027-01-09")).toBe("not_working_day");
    expect(awayOn(undefined, "2027-01-09")).toBeNull();
    expect(awayOn(weekdays, "")).toBeNull();
  });

  it("summarises the days under a name", () => {
    expect(availabilitySummary(undefined, "2027-01-01")).toBe("Working days not set");
    expect(availabilitySummary(weekdays, "2027-01-01")).toBe("Mon, Tue, Wed, Thu, Fri · 1 day off coming up");
    expect(availabilitySummary(weekdays, "2027-02-01")).toBe("Mon, Tue, Wed, Thu, Fri");
    expect(availabilitySummary({ ...weekdays, workingDays: [1, 2, 3, 4, 5, 6, 7], daysOff: [] }, "2027-01-01")).toBe("Every day");
  });

  it("sends crew-availability.v1 sorted, and a retry of the same days keeps its commandId", async () => {
    expect(availabilityCommand(jordan.crewId, 1, { workingDays: [5, 1], daysOff: ["2027-02-01", "2027-01-05"] }, "c"))
      .toEqual({ version: "crew-availability.v1", commandId: "c", crewId: jordan.crewId, expectedRevision: 1,
        workingDays: [1, 5], daysOff: ["2027-01-05", "2027-02-01"] });
    const pending = { current: null as { payload: string; commandId: string } | null };
    request.mockResolvedValueOnce(Response.json({ code: "CREW_AVAILABILITY_UNAVAILABLE" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json(weekdays, { status: 201 }));
    const draft = { workingDays: [1, 2, 3, 4, 5], daysOff: ["2027-01-05"] };
    await expect(saveAvailability(jordan.crewId, 0, draft, pending)).rejects.toBeInstanceOf(AvailabilitySaveError);
    expect(await saveAvailability(jordan.crewId, 0, draft, pending)).toEqual(weekdays);
    const [first, second] = request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(first.commandId).toBe(second.commandId);
    expect(request.mock.calls[0]![0]).toBe(AVAILABILITY_PATH);
    expect(pending.current).toBeNull();
    expect(availabilityRefusal("CREW_AVAILABILITY_CREW_NOT_FOUND")).toMatch(/Nothing was saved\.$/u);
    expect(availabilityRefusal(undefined)).toMatch(/connection/u);
  });

  it("keeps each crew record's newest days from the crew read and from saves", async () => {
    request.mockResolvedValueOnce(Response.json({ crew: [jordan], availability: [weekdays] }));
    await store.load();
    expect(store.snapshot().availability).toEqual([weekdays]);
    store.availabilitySaved([{ ...weekdays, revision: 2, daysOff: [] }]);
    store.availabilitySaved([weekdays]);
    expect(store.snapshot().availability).toEqual([{ ...weekdays, revision: 2, daysOff: [] }]);
    expect(request).toHaveBeenCalledWith(CREW_PATH, { cache: "no-store" });
    // An older server without availability still loads the crew.
    request.mockResolvedValueOnce(Response.json({ crew: [jordan] }));
    await store.load();
    expect(store.snapshot()).toMatchObject({ complete: true, availability: [] });
  });

  it("the crew list shows each person's days, and the picker warns about a day off without blocking", async () => {
    request.mockResolvedValueOnce(Response.json({ crew: [jordan], availability: [weekdays] }));
    await store.load();
    const list = show(<CrewList/>);
    expect(list).toContain("Mon, Tue, Wed, Thu, Fri");
    expect(list).toContain("Working days and days off");
    expect(list).toContain("Add your crew from a list");
    expect(show(<CrewPicker assigneeRef={jordan.crewId} disabled={false} day="2027-01-05"/>)).toContain("They have that day off.");
    expect(show(<CrewPicker assigneeRef={jordan.crewId} disabled={false} day="2027-01-09"/>)).toContain("working days");
    expect(show(<CrewPicker assigneeRef={jordan.crewId} disabled={false} day="2027-01-04"/>)).not.toContain("crew-away-note");
    expect(show(<CrewPicker assigneeRef={null} disabled={false} day="2027-01-05"/>)).not.toContain("crew-away-note");
  });
});

describe("V2-DF-3 crew import", () => {
  it("takes a CSV file up to the limit whole, and refuses a longer one with a message instead of cutting it", () => {
    const atLimit = "x".repeat(IMPORT_MAX_CHARS);
    expect(fileImport(atLimit)).toEqual({ text: atLimit, problem: "" });
    const over = fileImport(`${atLimit}\nJordan Fictional, Electrician, 07700 900123`);
    expect(over.text).toBe("");
    expect(over.problem).toBe(tooLongMessage(IMPORT_MAX_CHARS + 44));
    expect(over.problem).toContain("20,044 characters, more than the 20,000");
    expect(over.problem).toContain("Nothing was added.");
  });

  const result: ImportResult = { version: "crew-import-result.v1", confirmed: false, rows: [
    { line: 1, status: "ready", displayName: "Jordan Fictional", trade: "Electrician", workingDays: [1, 2, 3, 4, 5] },
    { line: 2, status: "open", reason: "phone", text: "Al, Joiner, 07911 123456" }] };

  const confirmed = { ...result, confirmed: true, rows: [{ ...result.rows[0], status: "imported" }, result.rows[1]] };
  it("rejects incomplete or preview answers to an add, even on HTTP success", async () => {
    for (const reply of [result, { ...confirmed, rows: null }, { ...confirmed, rows: [{}] },
      { ...confirmed, rows: result.rows }, { ...confirmed, rows: [] }]) {
      request.mockResolvedValueOnce(Response.json(reply));
      await expect(sendImport("text", "page-a", "c")).rejects.toBeInstanceOf(ImportError);
    }
  });

  it("checks the list without adding, and adds under one commandId", async () => {
    request.mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json(confirmed));
    expect(await sendImport("text", "page-a")).toEqual(result);
    expect(JSON.parse(String(request.mock.calls[0]![1]?.body))).toEqual({ version: "crew-import-preview.v1", text: "text" });
    await sendImport("text", "page-a", "c");
    expect(JSON.parse(String(request.mock.calls[1]![1]?.body))).toEqual({ version: "crew-import.v1", commandId: "c", text: "text" });
    expect(request.mock.calls[0]![0]).toBe(IMPORT_PATH);
    request.mockResolvedValueOnce(Response.json({ code: "CREW_IMPORT_TOO_MANY_ROWS" }, { status: 400 }));
    await expect(sendImport("text", "page-a")).rejects.toEqual(new ImportError("CREW_IMPORT_TOO_MANY_ROWS"));
  });

  it("H1 CX-2: the check and the add both send the page's own session, and a switched session says nothing was added", async () => {
    request.mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json(confirmed));
    await sendImport("text", "page-a");
    await sendImport("text", "page-a", "c");
    for (const call of request.mock.calls) expect(new Headers(call[1]?.headers).get("x-jobguard-page-session")).toBe("page-a");
    request.mockResolvedValueOnce(Response.json({ code: "CREW_IMPORT_SESSION_CHANGED" }, { status: 409 }));
    await expect(sendImport("text", "page-a", "c")).rejects.toEqual(new ImportError("CREW_IMPORT_SESSION_CHANGED"));
    expect(importRefusals.CREW_IMPORT_SESSION_CHANGED).toContain("Nothing was added.");
  });

  it("shows ready rows and the rows left open with their line and reason", () => {
    const html = renderToStaticMarkup(<ImportRows result={result}/>);
    expect(html).toContain("1 ready to add. 1 left for you to check.");
    expect(html).toContain("Line 2");
    expect(html).toContain("made-up practice number");
    expect(renderToStaticMarkup(<ImportRows result={{ ...result, confirmed: true, rows: [{ ...result.rows[0]!, status: "imported" } as ImportResult["rows"][number]] }}/>))
      .toContain("Added 1 person to your crew.");
  });
});
