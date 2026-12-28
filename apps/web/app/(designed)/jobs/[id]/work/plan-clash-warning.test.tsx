import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { awayFor, awayText, clashesFor, clashText, gatherReturns, isClashView, PlanClashWarning, readClashes, uncheckedFor, uncheckedText } from "./plan-clash-warning";

const jobId = "00000000-0000-4000-8000-000000000001";
const scopeItemId = "00000000-0000-4000-8000-000000000010";
const view = { version: "v2-plan-clashes.v1" as const, jobId, tasks: [{ scopeItemId, taskKey: "tile", scheduledDate: "2027-03-01",
  clashes: [{ jobTitle: "Bathroom refit", scheduledDate: "2027-03-01" }] }] };
const shown = { scopeItemId, key: "tile", scheduledDate: "2027-03-01" };
const request = vi.fn<typeof fetch>();

beforeEach(() => { request.mockReset(); vi.stubGlobal("fetch", request); vi.stubGlobal("React", React); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("V2-E5A plan clash warning", () => {
  it("names the other job by title and date, and says the plan can still be saved", () => {
    expect(clashText(view.tasks[0]!.clashes)).toBe(
      "Also booked that day on Bathroom refit (1 Mar). Check before you confirm the day; you can still save this plan.");
  });

  // H1 CL-08: another job that books this crew couldn't be read. The warning names it and says the check is unknown.
  it("names an unreadable job beside the day the check read, and accepts only a list of titles", () => {
    const unread = { ...view, tasks: [{ ...view.tasks[0]!, clashes: [], unchecked: ["Loft conversion"] }] };
    expect(isClashView(unread, jobId)).toBe(true);
    expect(isClashView({ ...unread, tasks: [{ ...unread.tasks[0]!, unchecked: "Loft conversion" }] }, jobId)).toBe(false);
    expect(uncheckedFor(unread, shown)).toEqual(["Loft conversion"]);
    expect(uncheckedFor(unread, { ...shown, scheduledDate: "2027-02-28" })).toEqual([]);
    expect(uncheckedFor(view, shown)).toEqual([]);
    expect(uncheckedText(["Loft conversion"])).toBe(
      "Couldn't check Loft conversion for a clash just now. Check that job before you confirm the day; you can still save this plan.");
    const html = renderToStaticMarkup(<PlanClashWarning clashes={[]} unchecked={["Loft conversion"]}/>);
    expect(html).toContain('data-testid="plan-clash-unchecked"');
    expect(html).not.toContain('data-testid="plan-clash-warning"');
  });

  it("finds a task's clashes by scope item, task key and the day the card shows", () => {
    expect(clashesFor(view, shown)).toEqual(view.tasks[0]!.clashes);
    expect(clashesFor(view, { ...shown, key: "grout" })).toEqual([]);
    expect(clashesFor(null, shown)).toEqual([]);
    // The card still shows an older day than the check read: no warning beside the wrong day.
    expect(clashesFor(view, { ...shown, scheduledDate: "2027-02-28" })).toEqual([]);
    expect(clashesFor(view, { ...shown, scheduledDate: null })).toEqual([]);
  });

  it("reads the check uncached, once per call, so every plan read gets its own answer", async () => {
    request.mockImplementation(async () => Response.json(view));
    expect(await readClashes(jobId)).toEqual(view);
    expect(await readClashes(jobId)).toEqual(view);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledWith(`/api/v2-backend/jobs/${jobId}/plan-clashes`, { cache: "no-store" });
  });

  it("gathers the events of one return into one plan refresh, and never drops a later return", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn();
    const returns = gatherReturns(refresh);
    returns.returned(); returns.returned(); // focus and visibilitychange of one return
    await vi.advanceTimersByTimeAsync(50);
    expect(refresh).toHaveBeenCalledTimes(1);
    returns.returned(); // a quick second return still refreshes again
    await vi.advanceTimersByTimeAsync(50);
    expect(refresh).toHaveBeenCalledTimes(2);
    returns.returned(); returns.stop();
    await vi.advanceTimersByTimeAsync(50);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("is chosen at render time for the day the card shows, so an old answer never sits beside a new day", () => {
    const markup = (scheduledDate: string) => renderToStaticMarkup(<PlanClashWarning clashes={clashesFor(view, { ...shown, scheduledDate })}/>);
    expect(markup("2027-03-01")).toContain("Also booked that day on Bathroom refit");
    // The builder has just moved the task to the 2nd; the answer for the 1st is still the latest one read.
    expect(markup("2027-03-02")).toBe("");
  });

  it("is mounted on every task of the Plan card, from the card's own clash read", () => {
    const card = readFileSync(join(__dirname, "work-plan.tsx"), "utf8");
    expect(card).toContain("const clashView = usePlanClashes(jobId, plan, refreshOnReturn);");
    expect(card).toMatch(/<h3>\{task\.position\}\. \{task\.title\}<\/h3>[\s\S]*<PlanClashWarning clashes=\{clashesFor\(clashView, task\)\} away=\{awayFor\(clashView, task\)\} unchecked=\{uncheckedFor\(clashView, task\)\}\/>[\s\S]*\{taskEditor\(task\)\}/u);
  });

  it("shows nothing when the check is refused or cannot be read", async () => {
    request.mockResolvedValueOnce(Response.json({ code: "NOT_FOUND" }, { status: 404 }));
    expect(await readClashes(jobId)).toBeNull();
    request.mockRejectedValueOnce(new Error("offline"));
    expect(await readClashes(jobId)).toBeNull();
  });

  it("shows nothing when a 200 reply is cut off after a good read", async () => {
    request.mockImplementationOnce(async () => Response.json(view));
    expect(await readClashes(jobId)).toEqual(view);
    const cut = new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('{"tasks":['));
      controller.error(new Error("connection reset"));
    } });
    request.mockResolvedValueOnce(new Response(cut, { status: 200, headers: { "Content-Type": "application/json" } }));
    expect(await readClashes(jobId)).toBeNull();
  });

  it("shows nothing for a 200 reply of the wrong shape or for another job, after a good read", async () => {
    request.mockImplementationOnce(async () => Response.json(view));
    expect(await readClashes(jobId)).toEqual(view);
    for (const [version, body] of [[13, { ...view, tasks: null }], [14, { ...view, version: "v2-plan-clashes.v0" }],
      [15, { ...view, jobId: scopeItemId }], [16, { ...view, tasks: [{ ...view.tasks[0], clashes: [null] }] }], [17, null]] as const) {
      request.mockImplementationOnce(async () => Response.json(body));
      expect(await readClashes(jobId), `reply ${version}`).toBeNull();
    }
    expect(isClashView(view, jobId)).toBe(true);
  });

  it("DF-3: shows an away warning only beside the day the check read, and accepts an older reply without one", () => {
    const away = { ...view, tasks: [{ ...view.tasks[0]!, clashes: [], away: "day_off" as const }] };
    expect(isClashView(away, jobId)).toBe(true);
    expect(isClashView(view, jobId)).toBe(true);
    expect(isClashView({ ...away, tasks: [{ ...away.tasks[0], away: "holiday" }] }, jobId)).toBe(false);
    expect(awayFor(away, shown)).toBe("day_off");
    expect(awayFor(away, { ...shown, scheduledDate: "2027-02-28" })).toBeNull();
    expect(awayFor(view, shown)).toBeNull();
    const markup = renderToStaticMarkup(<PlanClashWarning clashes={[]} away="not_working_day"/>);
    expect(markup).toContain('data-testid="plan-away-warning"');
    expect(markup).toContain("working days");
    expect(markup).not.toContain("plan-clash-warning");
    expect(awayText("day_off")).toMatch(/day off\. .*you can still save this plan\.$/u);
    expect(renderToStaticMarkup(<PlanClashWarning clashes={[]}/>)).toBe("");
  });
});
