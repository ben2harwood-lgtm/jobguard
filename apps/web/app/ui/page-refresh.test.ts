import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as React from "react";
import { JOB_SAVED_EVENT } from "./job-page-fetch";
import { PAGE_REFRESH_MS, startPageRefresh } from "./page-refresh";
import { Readiness } from "./readiness";
import { ThingsToCheck } from "./things-to-check";

// Run the panels' mount effects and button handlers with the real jobPageFetch.
const cleanups: Array<() => void> = [];
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => [initial, vi.fn()],
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => boolean) => snapshot(),
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (cleanup) cleanups.push(cleanup);
  },
}));

let doc: EventTarget & { visibilityState: string };
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("React", React);
  vi.stubGlobal("window", new EventTarget());
  doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", doc);
});
afterEach(() => {
  cleanups.splice(0).forEach(stop => stop());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const saved = (jobId: string) => window.dispatchEvent(new CustomEvent(JOB_SAVED_EVENT, { detail: { jobId } }));
const settle = () => vi.advanceTimersByTimeAsync(0);

it("reads readiness just once after the record button saves, then resumes the 5 s cadence", async () => {
  const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ snapshot: null }));
  vi.stubGlobal("fetch", request);
  const panel = Readiness({ jobId: "job-1" });
  await settle();
  expect(request).toHaveBeenCalledOnce();
  const button = React.Children.toArray(panel.props.children).find(child =>
    React.isValidElement(child) && child.type === "button");
  if (!React.isValidElement<{ onClick: () => void }>(button)) throw new Error("Missing record button");
  button.props.onClick();
  await settle();
  const path = "/api/jobs/job-1/readiness";
  expect(request.mock.calls.map(([url, init]) => [init?.method ?? "GET", url])).toEqual([
    ["GET", path], ["POST", path + "/plan"], ["GET", path],
  ]);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(request).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenLastCalledWith(path, { cache: "no-store" });
  expect(request).toHaveBeenCalledTimes(4);
});

it.each([
  { name: "Readiness", Panel: Readiness },
  { name: "Things to check", Panel: ThingsToCheck },
])("$name serializes the initial read and coalesces refreshes", async ({ Panel }) => {
  const first = Promise.withResolvers<Response>();
  const request = vi.fn<typeof fetch>().mockReturnValueOnce(first.promise)
    .mockImplementation(async () => Response.json({ snapshot: null, state: null }));
  vi.stubGlobal("fetch", request);
  Panel({ jobId: "job-1" });
  await settle();
  expect(request).toHaveBeenCalledOnce();
  saved("job-1");
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(PAGE_REFRESH_MS * 2);
  expect(request).toHaveBeenCalledOnce();
  first.resolve(Response.json({ snapshot: null, state: null }));
  await settle();
  expect(request).toHaveBeenCalledTimes(2);
});

it.each(["save", "focus"])("queues one %s refresh across a rejection and discards pending work on cleanup", async trigger => {
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
  const refresh = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const stop = startPageRefresh("job-1", refresh);
  saved("job-1"); await settle();
  const notify = () => trigger === "save" ? saved("job-1") : window.dispatchEvent(new Event("focus"));
  notify(); notify(); await settle();
  expect(refresh).toHaveBeenCalledOnce();
  first.reject(new Error("offline")); await settle();
  expect(refresh).toHaveBeenCalledTimes(2);
  saved("job-1"); stop();
  second.resolve(); await settle();
  expect(refresh).toHaveBeenCalledTimes(2);
});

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
  expect(refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(PAGE_REFRESH_MS);
  expect(refresh).toHaveBeenCalledTimes(2);
  stop();
});

it("waits for visibility before draining a save queued during a read", async () => {
  const first = Promise.withResolvers<void>();
  const refresh = vi.fn().mockReturnValueOnce(first.promise);
  const stop = startPageRefresh("job-1", refresh);
  saved("job-1"); await settle();
  saved("job-1");
  doc.visibilityState = "hidden";
  first.resolve(); await settle();
  expect(refresh).toHaveBeenCalledOnce();
  doc.visibilityState = "visible"; doc.dispatchEvent(new Event("visibilitychange")); await settle();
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
