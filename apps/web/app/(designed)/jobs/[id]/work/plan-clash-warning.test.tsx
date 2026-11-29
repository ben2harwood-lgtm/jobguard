import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clashesFor, clashText, isClashView, pageReturned, readClashes, watchReturns } from "./plan-clash-warning";

const jobId = "00000000-0000-4000-8000-000000000001";
const scopeItemId = "00000000-0000-4000-8000-000000000010";
const view = { version: "v2-plan-clashes.v1" as const, jobId, tasks: [{ scopeItemId, taskKey: "tile", scheduledDate: "2027-03-01",
  clashes: [{ jobTitle: "Bathroom refit", scheduledDate: "2027-03-01" }] }] };
const shown = { scopeItemId, key: "tile", scheduledDate: "2027-03-01" };
const request = vi.fn<typeof fetch>();

beforeEach(() => { request.mockReset(); vi.stubGlobal("fetch", request); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("V2-E5A plan clash warning", () => {
  it("names the other job by title and date, and says the plan can still be saved", () => {
    expect(clashText(view.tasks[0]!.clashes)).toBe(
      "Also booked that day on Bathroom refit (1 Mar). Check before you confirm the day; you can still save this plan.");
  });

  it("finds a task's clashes by scope item, task key and the day the card shows", () => {
    expect(clashesFor(view, shown)).toEqual(view.tasks[0]!.clashes);
    expect(clashesFor(view, { ...shown, key: "grout" })).toEqual([]);
    expect(clashesFor(null, shown)).toEqual([]);
    // The card still shows an older day than the check read: no warning beside the wrong day.
    expect(clashesFor(view, { ...shown, scheduledDate: "2027-02-28" })).toEqual([]);
    expect(clashesFor(view, { ...shown, scheduledDate: null })).toEqual([]);
  });

  it("shares one uncached read per plan version, and reads afresh later", async () => {
    vi.useFakeTimers();
    request.mockImplementation(async () => Response.json(view));
    const [a, b] = [readClashes(jobId, 4), readClashes(jobId, 4)];
    expect(a).toBe(b);
    expect(await a).toEqual(view);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(`/api/v2-backend/jobs/${jobId}/plan-clashes`, { cache: "no-store" });
    await readClashes(jobId, 5);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await readClashes(jobId, 4);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("gathers the events of one return into one round, and never drops a later return", async () => {
    vi.useFakeTimers();
    const rounds: number[] = [];
    const unwatch = watchReturns(round => rounds.push(round));
    pageReturned(); pageReturned(); // focus and visibilitychange of one return
    await vi.advanceTimersByTimeAsync(50);
    expect(rounds).toHaveLength(1);
    pageReturned(); // a quick second return still gets its own round
    await vi.advanceTimersByTimeAsync(50);
    expect(rounds).toEqual([rounds[0], rounds[0]! + 1]);
    unwatch();
    request.mockImplementation(async () => Response.json(view));
    expect(readClashes(jobId, 11, rounds[0])).not.toBe(readClashes(jobId, 11, rounds[1]));
  });

  it("shows nothing when the check is refused or cannot be read", async () => {
    request.mockResolvedValueOnce(Response.json({ code: "NOT_FOUND" }, { status: 404 }));
    expect(await readClashes(jobId, 7)).toBeNull();
    request.mockRejectedValueOnce(new Error("offline"));
    expect(await readClashes(jobId, 8)).toBeNull();
  });

  it("shows nothing when a 200 reply is cut off after a good read", async () => {
    request.mockImplementationOnce(async () => Response.json(view));
    expect(await readClashes(jobId, 9)).toEqual(view);
    const cut = new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('{"tasks":['));
      controller.error(new Error("connection reset"));
    } });
    request.mockResolvedValueOnce(new Response(cut, { status: 200, headers: { "Content-Type": "application/json" } }));
    expect(await readClashes(jobId, 10)).toBeNull();
  });

  it("shows nothing for a 200 reply of the wrong shape or for another job, after a good read", async () => {
    request.mockImplementationOnce(async () => Response.json(view));
    expect(await readClashes(jobId, 12)).toEqual(view);
    for (const [version, body] of [[13, { ...view, tasks: null }], [14, { ...view, version: "v2-plan-clashes.v0" }],
      [15, { ...view, jobId: scopeItemId }], [16, { ...view, tasks: [{ ...view.tasks[0], clashes: [null] }] }], [17, null]] as const) {
      request.mockImplementationOnce(async () => Response.json(body));
      expect(await readClashes(jobId, version)).toBeNull();
      expect(clashesFor(await readClashes(jobId, version), shown)).toEqual([]);
    }
    expect(isClashView(view, jobId)).toBe(true);
  });
});
