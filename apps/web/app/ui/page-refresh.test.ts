import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { JOB_SAVED_EVENT } from "./job-page-fetch";
import { PAGE_REFRESH_MS, startPageRefresh } from "./page-refresh";

let doc: EventTarget & { visibilityState: string };
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", doc);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const saved = (jobId: string) => window.dispatchEvent(new CustomEvent(JOB_SAVED_EVENT, { detail: { jobId } }));
const settle = () => vi.advanceTimersByTimeAsync(0);

it("refreshes every 5 s, not every 1.5 s", async () => {
  const refresh = vi.fn();
  const stop = startPageRefresh("job-1", refresh);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(refresh).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(PAGE_REFRESH_MS * 2);
  expect(refresh).toHaveBeenCalledTimes(3);
  stop();
});

it("never starts a second read while one is still out", async () => {
  let finish!: () => void;
  const refresh = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const stop = startPageRefresh("job-1", refresh);
  await vi.advanceTimersByTimeAsync(PAGE_REFRESH_MS * 3);
  saved("job-1"); window.dispatchEvent(new Event("focus")); await settle();
  expect(refresh).toHaveBeenCalledTimes(1);
  finish(); await settle();
  await vi.advanceTimersByTimeAsync(PAGE_REFRESH_MS);
  expect(refresh).toHaveBeenCalledTimes(2);
  stop();
});

it("pauses while the page is hidden and refreshes when it is shown again", async () => {
  const refresh = vi.fn();
  const stop = startPageRefresh("job-1", refresh);
  doc.visibilityState = "hidden";
  await vi.advanceTimersByTimeAsync(PAGE_REFRESH_MS * 4);
  expect(refresh).not.toHaveBeenCalled();
  doc.visibilityState = "visible"; doc.dispatchEvent(new Event("visibilitychange")); await settle();
  expect(refresh).toHaveBeenCalledTimes(1);
  stop();
});

it("refreshes at once after this job's save only, keeps going after a failed read, and stops cleanly", async () => {
  const refresh = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
  const stop = startPageRefresh("job-1", refresh);
  saved("job-2"); await settle();
  expect(refresh).not.toHaveBeenCalled();
  saved("job-1"); await settle();
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(PAGE_REFRESH_MS);
  expect(refresh).toHaveBeenCalledTimes(2);
  stop();
  saved("job-1"); window.dispatchEvent(new Event("focus")); await vi.advanceTimersByTimeAsync(PAGE_REFRESH_MS * 3);
  expect(refresh).toHaveBeenCalledTimes(2);
});
