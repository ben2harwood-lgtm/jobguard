import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { holdInView } from "./hold-in-view";

let resized: () => void, disconnected: boolean;
const listeners = new Map<string, () => void>();
const main = { parentElement: null };
const target = { parentElement: main, scrollIntoView: vi.fn() };
beforeEach(() => {
  vi.useFakeTimers(); listeners.clear(); disconnected = false; target.scrollIntoView.mockClear();
  vi.stubGlobal("ResizeObserver", class {
    constructor(run: () => void) { resized = () => { if (!disconnected) run(); }; }
    observe(element: unknown) { expect(element).toBe(main); }
    disconnect() { disconnected = true; }
  });
  vi.stubGlobal("window", { addEventListener: (name: string, run: () => void) => listeners.set(name, run),
    removeEventListener: (name: string) => listeners.delete(name) });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const hold = () => holdInView(target as unknown as Element);

it("scrolls again when cards above the section grow", () => {
  hold();
  expect(target.scrollIntoView).toHaveBeenCalledTimes(1);
  resized(); resized();
  expect(target.scrollIntoView).toHaveBeenCalledTimes(3);
});
it.each(["wheel", "touchstart", "pointerdown", "keydown"])("lets go as soon as the person uses the page (%s)", name => {
  hold(); listeners.get(name)!(); resized();
  expect(target.scrollIntoView).toHaveBeenCalledTimes(1);
  expect(listeners.size).toBe(0);
});
it("lets go by itself after 10 seconds, and when the screen closes", () => {
  hold(); vi.advanceTimersByTime(10_000); resized();
  expect(target.scrollIntoView).toHaveBeenCalledTimes(1);
  disconnected = false;
  hold()(); resized();
  expect(target.scrollIntoView).toHaveBeenCalledTimes(2);
  expect(listeners.size).toBe(0);
});
