import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";

// Effects run once by hand, so the test sees exactly the reads the provider makes.
const hooks = vi.hoisted(() => ({ effects: [] as (() => void | (() => void))[], cleanups: [] as (() => void)[] }));
vi.mock("react", async original => ({ ...await original<typeof import("react")>(),
  useState: (initial: unknown) => [initial, () => undefined],
  useEffect: (fn: () => void | (() => void)) => { hooks.effects.push(fn); } }));
// The job snapshot's own shape is tested with its contract; here any good answer reads as a live job.
vi.mock("@jobguard/api/workspace-contracts", () => ({ jobWorkspaceResponseV1: { parse: () => ({ job: { status: "live" } }) } }));
import { WATCHDOG_STATUS_POLL_MS, WatchdogStatusProvider } from "./watchdog-panel";

const jobId = "11111111-1111-4111-8111-111111111111";
afterEach(() => { for (const cleanup of hooks.cleanups.splice(0)) cleanup(); hooks.effects.length = 0; vi.useRealTimers(); vi.unstubAllGlobals(); });

function open(fetchImpl?: () => Promise<unknown>) {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const fetch = vi.fn(fetchImpl ?? (async () => ({ ok: true, json: async () => ({}) })));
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

// #1751 review: a save during a read must not be dropped, or the old status could show for 15 s.
it("a save during a read gets one more read after it", async () => {
  let finish!: () => void; let calls = 0;
  const page = open(() => { calls++; return calls === 1 ? new Promise(resolve => { finish = () => resolve({ ok: true, json: async () => ({}) }); }) : Promise.resolve({ ok: true, json: async () => ({}) }); });
  await vi.advanceTimersByTimeAsync(0); expect(page.reads()).toBe(1);
  page.win.dispatchEvent(new CustomEvent("job-lifecycle-changed", { detail: jobId }));
  page.win.dispatchEvent(new CustomEvent("job-saved", { detail: { jobId } }));
  await vi.advanceTimersByTimeAsync(0); expect(page.reads()).toBe(1);
  finish(); await vi.advanceTimersByTimeAsync(0);
  expect(page.reads()).toBe(2);
  await vi.advanceTimersByTimeAsync(0); expect(page.reads()).toBe(2);
});

it("a failed read is tried once more after 2 s, not left until the next poll", async () => {
  let calls = 0;
  const page = open(async () => { calls++; return calls === 1 ? { ok: false, json: async () => ({}) } : { ok: true, json: async () => ({}) }; });
  await vi.advanceTimersByTimeAsync(0); expect(page.reads()).toBe(1);
  await vi.advanceTimersByTimeAsync(1999); expect(page.reads()).toBe(1);
  await vi.advanceTimersByTimeAsync(1); expect(page.reads()).toBe(2);
  await vi.advanceTimersByTimeAsync(12_000); expect(page.reads()).toBe(2);
});

// #1751 review round 2: a lasting failure must not read every 2 s.
it("a lasting failure is retried once, then waits for the 15 s poll", async () => {
  const page = open(async () => ({ ok: false, json: async () => ({}) }));
  await vi.advanceTimersByTimeAsync(0); expect(page.reads()).toBe(1);
  await vi.advanceTimersByTimeAsync(2000); expect(page.reads()).toBe(2);
  await vi.advanceTimersByTimeAsync(12_999); expect(page.reads()).toBe(2);
  await vi.advanceTimersByTimeAsync(1); expect(page.reads()).toBe(3);
  await vi.advanceTimersByTimeAsync(14_999); expect(page.reads()).toBe(3);
  await vi.advanceTimersByTimeAsync(1); expect(page.reads()).toBe(4);
});

it("a failed read while the page is hidden is not retried until the page is seen", async () => {
  const page = open(async () => ({ ok: false, json: async () => ({}) }));
  page.doc.visibilityState = "hidden";
  await vi.advanceTimersByTimeAsync(0); expect(page.reads()).toBe(1);
  await vi.advanceTimersByTimeAsync(60_000); expect(page.reads()).toBe(1);
});

it("a good read resets the retry, so the next run of failures is retried once again", async () => {
  let calls = 0;
  const page = open(async () => { calls++; return calls === 3 ? { ok: true, json: async () => ({}) } : { ok: false, json: async () => ({}) }; });
  await vi.advanceTimersByTimeAsync(0); await vi.advanceTimersByTimeAsync(2000); expect(page.reads()).toBe(2);
  await vi.advanceTimersByTimeAsync(13_000); expect(page.reads()).toBe(3);
  await vi.advanceTimersByTimeAsync(15_000); expect(page.reads()).toBe(4);
  await vi.advanceTimersByTimeAsync(2000); expect(page.reads()).toBe(5);
});
