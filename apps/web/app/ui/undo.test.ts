// CW-35: the shared 10-second Undo. Uses the repository's hook-driven test pattern (React's hooks replaced by a tiny
// re-render harness) so the timer, the deferred commit and page-leave can be checked without a browser.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UNDO_MS, useUndo } from "./undo";

const hooks = vi.hoisted(() => {
  let cursor = 0, slots: unknown[] = [], pending: (() => void)[] = [], cleanups: (() => void)[] = [];
  const changed = (old: readonly unknown[] | undefined, next: readonly unknown[]) => !old || next.some((v, i) => !Object.is(v, old[i]));
  return {
    render() { cursor = 0; },
    effects() { pending.splice(0).forEach(fn => fn()); },
    unmount() { cleanups.splice(0).forEach(fn => fn()); },
    reset() { cleanups = []; slots = []; pending = []; cursor = 0; },
    useState(initial: unknown) { const i = cursor++; if (!(i in slots)) slots[i] = initial; return [slots[i], (v: unknown) => { slots[i] = typeof v === "function" ? (v as (x: unknown) => unknown)(slots[i]) : v; }]; },
    useRef(initial: unknown) { const i = cursor++; return (slots[i] ??= { current: initial }); },
    useCallback(fn: unknown, deps: readonly unknown[]) { const i = cursor++, old = slots[i] as { deps: readonly unknown[]; fn: unknown } | undefined; if (changed(old?.deps, deps)) slots[i] = { deps, fn }; return (slots[i] as { fn: unknown }).fn; },
    useEffect(fn: () => void | (() => void), deps: readonly unknown[]) { const i = cursor++, old = slots[i] as readonly unknown[] | undefined; if (changed(old, deps)) { slots[i] = deps; pending.push(() => { const done = fn(); if (done) cleanups.push(done); }); } },
  };
});
vi.mock("react", () => ({ useState: hooks.useState, useRef: hooks.useRef, useCallback: hooks.useCallback, useEffect: hooks.useEffect }));


const listeners = new Map<string, () => void>();
beforeEach(() => {
  vi.useFakeTimers();
  hooks.reset();
  listeners.clear();
  vi.stubGlobal("window", { addEventListener: (name: string, fn: () => void) => listeners.set(name, fn), removeEventListener: (name: string) => listeners.delete(name) });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function mount() {
  const view = () => { hooks.render(); const undo = useUndo(); hooks.effects(); return undo; };
  return view;
}
const flush = () => vi.advanceTimersByTimeAsync(0);

it("keeps Undo for 10 seconds, then runs the server step once and clears", async () => {
  const view = mount();
  const commit = vi.fn(), restore = vi.fn();
  view().offer({ message: "Task removed.", restore, commit });
  expect(view().pending?.message).toBe("Task removed.");
  await vi.advanceTimersByTimeAsync(UNDO_MS - 1);
  expect(commit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(commit).toHaveBeenCalledTimes(1);
  expect(commit).toHaveBeenCalledWith(false);
  expect(view().pending).toBeNull();
  expect(restore).not.toHaveBeenCalled();
});

it("Undo puts the change back and the server step never runs", async () => {
  const view = mount();
  const commit = vi.fn(), restore = vi.fn();
  view().offer({ message: "Draft discarded.", restore, commit });
  view().undo();
  expect(restore).toHaveBeenCalledTimes(1);
  expect(view().pending).toBeNull();
  await vi.advanceTimersByTimeAsync(UNDO_MS * 2);
  expect(commit).not.toHaveBeenCalled();
  view().undo();
  expect(restore).toHaveBeenCalledTimes(1);
});

it("a second removal settles the first one, and only the second can be undone", async () => {
  const view = mount();
  const first = { message: "One removed.", restore: vi.fn(), commit: vi.fn() };
  const second = { message: "Two removed.", restore: vi.fn(), commit: vi.fn() };
  view().offer(first);
  view().offer(second);
  await flush();
  expect(first.commit).toHaveBeenCalledWith(false);
  expect(view().pending?.message).toBe("Two removed.");
  view().undo();
  expect(second.restore).toHaveBeenCalledTimes(1);
  expect(first.restore).not.toHaveBeenCalled();
  expect(second.commit).not.toHaveBeenCalled();
});

it("leaving the page sends the server step straight away, marked as leaving", async () => {
  const view = mount();
  const commit = vi.fn();
  view().offer({ message: "Mail dismissed.", restore: vi.fn(), commit });
  listeners.get("pagehide")!();
  await flush();
  expect(commit).toHaveBeenCalledWith(true);
  await vi.advanceTimersByTimeAsync(UNDO_MS);
  expect(commit).toHaveBeenCalledTimes(1);
});

it("closing the screen settles a pending change as leaving", async () => {
  const view = mount();
  const commit = vi.fn();
  view().offer({ message: "Stage removed.", restore: vi.fn(), commit });
  hooks.unmount();
  await flush();
  expect(commit).toHaveBeenCalledWith(true);
});

it("close ends the window and keeps the change, so a later Undo does nothing", async () => {
  const view = mount();
  const commit = vi.fn(), restore = vi.fn();
  view().offer({ message: "Stage 3 removed.", restore, commit });
  view().close();
  await flush();
  expect(commit).toHaveBeenCalledWith(false);
  expect(view().pending).toBeNull();
  view().undo();
  expect(restore).not.toHaveBeenCalled();
});

it("coming back to the page from the browser's back-forward cache drops an Undo that was already settled", async () => {
  const view = mount();
  const commit = vi.fn(), restore = vi.fn();
  view().offer({ message: "Mail dismissed.", restore, commit });
  listeners.get("pagehide")!();
  await flush();
  expect(commit).toHaveBeenCalledWith(true);
  expect(view().pending).not.toBeNull();
  listeners.get("pageshow")!();
  expect(view().pending).toBeNull();
  view().undo();
  expect(restore).not.toHaveBeenCalled();
});

it("a page shown again keeps an Undo that is still open", () => {
  const view = mount();
  view().offer({ message: "Stage removed.", restore: vi.fn() });
  listeners.get("pageshow")!();
  expect(view().pending?.message).toBe("Stage removed.");
});
