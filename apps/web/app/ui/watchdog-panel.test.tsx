import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";

// Effects run once by hand, so the test sees exactly the reads the provider makes.
const hooks = vi.hoisted(() => ({ effects: [] as (() => void | (() => void))[], cleanups: [] as (() => void)[] }));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(),
  useState: (initial: unknown) => [initial, () => undefined],
  useEffect: (fn: () => void | (() => void)) => { hooks.effects.push(fn); } }));
import { WATCHDOG_STATUS_POLL_MS, WatchdogStatusProvider } from "./watchdog-panel";

const jobId = "11111111-1111-4111-8111-111111111111";
afterEach(() => { for (const cleanup of hooks.cleanups.splice(0)) cleanup(); hooks.effects.length = 0; vi.useRealTimers(); vi.unstubAllGlobals(); });

function open() {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
  const win = new EventTarget(), doc = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
  vi.stubGlobal("fetch", fetch); vi.stubGlobal("window", win); vi.stubGlobal("document", doc); vi.stubGlobal("React", React);
  WatchdogStatusProvider({ jobId, initialStatus: "live", children: null });
  for (const effect of hooks.effects.splice(0)) { const cleanup = effect(); if (cleanup) hooks.cleanups.push(cleanup); }
  return { fetch, win, doc, reads: () => fetch.mock.calls.length };
}

it("reads the job status once on open, then every 15 s, not every 1.5 s", async () => {
  const page = open();
  expect(WATCHDOG_STATUS_POLL_MS).toBe(15000);
  await vi.advanceTimersByTimeAsync(0); expect(page.reads()).toBe(1);
  await vi.advanceTimersByTimeAsync(14_999); expect(page.reads()).toBe(1);
  await vi.advanceTimersByTimeAsync(1); expect(page.reads()).toBe(2);
  await vi.advanceTimersByTimeAsync(60_000); expect(page.reads()).toBe(6);
});

it("does not read while the page is hidden, and reads at once when it is seen again", async () => {
  const page = open();
  await vi.advanceTimersByTimeAsync(0);
  page.doc.visibilityState = "hidden";
  await vi.advanceTimersByTimeAsync(120_000); expect(page.reads()).toBe(1);
  page.doc.visibilityState = "visible"; page.doc.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0); expect(page.reads()).toBe(2);
});

it("reads at once when a panel saves this job or changes its stage, and ignores other jobs", async () => {
  const page = open();
  await vi.advanceTimersByTimeAsync(0);
  page.win.dispatchEvent(new CustomEvent("job-saved", { detail: { jobId } })); await vi.advanceTimersByTimeAsync(0);
  expect(page.reads()).toBe(2);
  page.win.dispatchEvent(new CustomEvent("job-lifecycle-changed", { detail: jobId })); await vi.advanceTimersByTimeAsync(0);
  expect(page.reads()).toBe(3);
  page.win.dispatchEvent(new CustomEvent("job-saved", { detail: { jobId: "22222222-2222-4222-8222-222222222222" } }));
  page.win.dispatchEvent(new CustomEvent("job-lifecycle-changed", { detail: "22222222-2222-4222-8222-222222222222" }));
  await vi.advanceTimersByTimeAsync(0); expect(page.reads()).toBe(3);
});

it("stops reading when the page closes", async () => {
  const page = open();
  await vi.advanceTimersByTimeAsync(0);
  for (const cleanup of hooks.cleanups.splice(0)) cleanup();
  page.win.dispatchEvent(new Event("focus")); await vi.advanceTimersByTimeAsync(60_000);
  expect(page.reads()).toBe(1);
});
