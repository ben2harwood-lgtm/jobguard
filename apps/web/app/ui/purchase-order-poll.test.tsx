import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { orderPollShown } from "./purchase-order-state";

// The purchase order waits for materials by reading every 1.5 seconds. Folded away (no layout box) or in a background
// tab it must not read at all; it starts again once the panel is on screen.
const state = vi.hoisted(() => ({ effects: [] as (() => unknown)[], panel: { current: null as unknown } }));
vi.mock("react", async original => ({
  ...await original<typeof React>(),
  useState: (initial: unknown) => [typeof initial === "function" ? (initial as () => unknown)() : initial, vi.fn()],
  useRef: () => state.panel,
  useCallback: (fn: unknown) => fn,
  useEffect: (effect: () => unknown) => { state.effects.push(effect); },
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
import { PurchaseOrder } from "./purchase-order";

const fetches = vi.fn(async () => new Response(JSON.stringify({ materials: [], order: null }), { status: 200 }));
const page = { hidden: false };
// A real panel: checkVisibility() is false inside a closed fold even though it still has a layout box.
const box = (seen: number) => ({ checkVisibility: () => seen > 0, closest: () => null });
// An older browser with no checkVisibility: a closed fold around the panel is enough to stop.
const oldBox = (folded: boolean) => ({ closest: (selector: string) => selector === "details:not([open])" && folded ? {} : null });
beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("React", React); vi.stubGlobal("fetch", fetches); vi.stubGlobal("document", page);
  state.effects = []; fetches.mockClear(); page.hidden = false;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("polls only while the panel is on screen in a visible page", async () => {
  state.panel.current = box(0);
  PurchaseOrder({ jobId: "11111111-1111-4111-8111-111111111111" });
  const stops = state.effects.map(effect => effect());
  await vi.advanceTimersByTimeAsync(0);
  const first = fetches.mock.calls.length;
  // Folded: nothing for ten seconds.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetches.mock.calls.length).toBe(first);
  // On screen but in a background tab: still nothing.
  state.panel.current = box(1); page.hidden = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(fetches.mock.calls.length).toBe(first);
  // On screen and visible: it reads again.
  page.hidden = false;
  await vi.advanceTimersByTimeAsync(1_600);
  expect(fetches.mock.calls.length).toBeGreaterThan(first);
  for (const stop of stops) if (typeof stop === "function") stop();
});

it("orderPollShown needs a panel the browser can see in a visible page", () => {
  expect(orderPollShown(box(1), { hidden: false })).toBe(true);
  expect(orderPollShown(box(0), { hidden: false })).toBe(false);
  expect(orderPollShown(box(1), { hidden: true })).toBe(false);
  expect(orderPollShown(null, { hidden: false })).toBe(false);
  expect(orderPollShown(oldBox(true), { hidden: false })).toBe(false);
  expect(orderPollShown(oldBox(false), { hidden: false })).toBe(true);
  expect(orderPollShown(oldBox(false), { hidden: true })).toBe(false);
});
