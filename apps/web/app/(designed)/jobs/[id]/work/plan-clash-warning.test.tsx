import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clashesFor, clashText, pageReturned, readClashes } from "./plan-clash-warning";

const jobId = "00000000-0000-4000-8000-000000000001";
const scopeItemId = "00000000-0000-4000-8000-000000000010";
const view = { tasks: [{ scopeItemId, taskKey: "tile", clashes: [{ jobTitle: "Bathroom refit", scheduledDate: "2027-03-01" }] }] };
const request = vi.fn<typeof fetch>();

beforeEach(() => { request.mockReset(); vi.stubGlobal("fetch", request); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("V2-E5A plan clash warning", () => {
  it("names the other job by title and date, and says the plan can still be saved", () => {
    expect(clashText(view.tasks[0]!.clashes)).toBe(
      "Also booked that day on Bathroom refit (1 Mar). Check before you confirm the day; you can still save this plan.");
  });

  it("finds a task's clashes by scope item and task key only", () => {
    expect(clashesFor(view, { scopeItemId, key: "tile" })).toEqual(view.tasks[0]!.clashes);
    expect(clashesFor(view, { scopeItemId, key: "grout" })).toEqual([]);
    expect(clashesFor(null, { scopeItemId, key: "tile" })).toEqual([]);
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

  it("shows nothing when the check is refused or cannot be read", async () => {
    request.mockResolvedValueOnce(Response.json({ code: "NOT_FOUND" }, { status: 404 }));
    expect(await readClashes(jobId, 7)).toBeNull();
    request.mockRejectedValueOnce(new Error("offline"));
    expect(await readClashes(jobId, 8)).toBeNull();
  });

  it("reads again after the page comes back into view, once for focus and visibility together", async () => {
    request.mockImplementation(async () => Response.json(view));
    const first = pageReturned(10_000);
    expect(pageReturned(10_500)).toBe(first);
    const second = pageReturned(11_000);
    expect(second).toBe(first + 1);
    expect(readClashes(jobId, 11, first)).not.toBe(readClashes(jobId, 11, second));
    expect(readClashes(jobId, 11, second)).toBe(readClashes(jobId, 11, second));
    await readClashes(jobId, 11, second);
    expect(request).toHaveBeenCalledTimes(2);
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
});
