import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ACCEPT_FIRST_MESSAGE, RECONCILE_MESSAGE, TaskConfirmation, V2PaymentSchedule } from "./v2-payment-schedule";

// PS-04 (desktop Codex P3 at dc05f285): the real schedule card, mounted on a small hook runtime that, like React,
// reruns an effect only when its dependencies change, with controlled fetch replies and fake timers for the 30 s poll.
type Slot = { deps?: readonly unknown[]; cleanup?: void | (() => void); value?: unknown; current?: unknown };
const rt = vi.hoisted(() => ({ slots: [] as Slot[], at: 0, effects: [] as Array<() => void> }));
const changed = (slot: Slot | undefined, deps: readonly unknown[]) =>
  !slot?.deps || deps.length !== slot.deps.length || deps.some((dep, index) => !Object.is(dep, slot.deps![index]));
vi.mock("react", async original => ({ ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const at = rt.at++;
    rt.slots[at] ??= { value: typeof initial === "function" ? (initial as () => unknown)() : initial };
    const slot = rt.slots[at]!;
    return [slot.value, (next: unknown) => { slot.value = typeof next === "function" ? next(slot.value) : next; }];
  },
  useRef: (initial: unknown) => { const at = rt.at++; return rt.slots[at] ??= { current: initial }; },
  // CW-35: the schedule's Undo hook uses useCallback; a plain call keeps this hook-free render working.
  useCallback: <T,>(callback: T) => callback,
  useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
    const at = rt.at++;
    const slot = rt.slots[at];
    if (!changed(slot, deps)) return;
    rt.slots[at] = { deps, cleanup: slot?.cleanup };
    rt.effects.push(() => { slot?.cleanup?.(); rt.slots[at]!.cleanup = effect(); });
  },
}));

const jobId = "00000000-0000-4000-8000-000000000001";
const view = (revision: string, frozen = false) => ({ jobId, quoteRevisionId: "quote-1", acceptedTotal: "1000.00", basis: "net",
  environment: "synthetic_demo", realExternalActions: 0,
  tasks: [{ scopeItemId: "s1", taskKey: "fit", variationRevisionId: revision,
    extra: { description: `Fit windows (${revision})`, quantity: revision === "rev-a" ? "1" : "5", unit: "item" } }],
  schedule: { version: frozen ? 2 : 1, extrasBeforeSchedule: "0.00", extrasSinceSchedule: "0.00", unscheduledExtras: "0.00",
    stages: [{ label: "Windows", amount: "300.00", trigger: { kind: "task", scopeItemId: "s1", taskKey: "fit" },
      status: frozen ? "due" : "planned", frozen, triggerRemoved: false, drafts: [] }] } });
let current: unknown = view("rev-a");
let refuse: string | null = null;
const posts: Record<string, unknown>[] = [];
const request = vi.fn<typeof fetch>(async (_url, init) => {
  if (refuse) return new Response(JSON.stringify({ code: refuse }), { status: 409 });
  if (init?.method === "POST") {
    posts.push(JSON.parse(String(init.body)));
    // The confirmation froze the stage: the reload after it shows version 2 with the stage due and fixed.
    current = view(String(posts.at(-1)?.variationRevisionId), true);
    return new Response(JSON.stringify({ version: 2 }), { status: 200 });
  }
  return new Response(JSON.stringify(current), { status: 200 });
});

let tree: React.ReactNode = null;
function elements(node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return [];
  const inner = node.type === TaskConfirmation ? TaskConfirmation(node.props as Parameters<typeof TaskConfirmation>[0])
    : node.props.children;
  return [node as React.ReactElement<Record<string, unknown>>, ...elements(inner)];
}
const text = (node: React.ReactNode): string => Array.isArray(node) ? node.map(text).join("")
  : React.isValidElement<{ children?: React.ReactNode }>(node) ? text(node.props.children)
    : node == null || typeof node === "boolean" ? "" : String(node);
async function settle() {
  for (let pass = 0; pass < 8; pass++) {
    rt.at = 0;
    tree = V2PaymentSchedule({ jobId });
    rt.effects.splice(0).forEach(run => run());
    await vi.advanceTimersByTimeAsync(5);
  }
}
const button = (label: string) => elements(tree).find(node => node.type === "button" && text(node.props.children as React.ReactNode).includes(label));
const alerts = () => elements(tree).filter(node => node.props.role === "alert").map(node => text(node.props.children as React.ReactNode));
const poll = async (revision: string, frozen = false) => { current = view(revision, frozen); await vi.advanceTimersByTimeAsync(30_000); await settle(); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", request);
  // CW-35: the Undo hook listens for pagehide; this node render has no window of its own.
  vi.stubGlobal("window", new EventTarget());
  rt.slots = []; rt.effects = []; posts.length = 0; current = view("rev-a"); refuse = null;
});
afterEach(() => {
  rt.slots.forEach(slot => typeof slot.cleanup === "function" && slot.cleanup());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const shownText = () => elements(tree).filter(node => node.type === "p").map(node => text(node.props.children as React.ReactNode));
const check = async () => { (button("I've checked the new work")!.props.onClick as () => void)(); await settle(); };

it("PS-04: polls that bring re-approved extras hold the confirmation until checked, then post the checked revision", async () => {
  await settle();
  expect(shownText()).toContain("Extra: Fit windows (rev-a) · 1 item");
  expect(button("Confirm task done")?.props.disabled).toBe(false);
  expect(alerts()).toEqual([]);

  // Poll: the extra was approved again (revision B, five windows). The card shows B's work and holds Confirm.
  await poll("rev-b");
  expect(shownText()).toContain("Extra: Fit windows (rev-b) · 5 item");
  expect(alerts().join(" ")).toContain("approved again since you opened the schedule");
  expect(button("Confirm task done")?.props.disabled).toBe(true);
  (button("Confirm task done")!.props.onClick as () => void)();
  await settle();
  expect(posts, "a held confirmation posts nothing, even if pressed").toEqual([]);
  await check();
  expect(button("Confirm task done")?.props.disabled).toBe(false);

  // Before it is confirmed, another approval (revision C) holds it again; checking C releases it.
  await poll("rev-c");
  expect(shownText()).toContain("Extra: Fit windows (rev-c) · 5 item");
  expect(button("Confirm task done")?.props.disabled).toBe(true);
  await check();
  expect(alerts()).toEqual([]);
  (button("Confirm task done")!.props.onClick as () => void)();
  await settle();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ version: "payment-schedule-task-done.v1", scopeItemId: "s1", taskKey: "fit",
    variationRevisionId: "rev-c", expectedVersion: 1 });

  // The reload shows the stage frozen at version 2: no confirmation is offered any more, and later polls post nothing.
  expect(shownText().join(" ")).toContain("Due now · amount fixed");
  expect(button("Confirm task done")).toBeUndefined();
  await poll("rev-d", true);
  expect(button("Confirm task done")).toBeUndefined();
  expect(posts).toHaveLength(1);
});

it("PS-05: a schedule that needs reconciling says so plainly instead of asking for a retry", async () => {
  await settle();
  expect(button("Confirm task done")?.props.disabled).toBe(false);
  refuse = "SCHEDULE_RECONCILE_CONFLICT";
  (button("Confirm task done")!.props.onClick as () => void)();
  await settle();
  expect(alerts()).toContain(RECONCILE_MESSAGE);
  expect(alerts().join(" ")).not.toContain("Try again");
  // A poll refused the same way keeps the same message.
  await vi.advanceTimersByTimeAsync(30_000); await settle();
  expect(alerts()).toEqual([RECONCILE_MESSAGE]);
});

it("before the quote is accepted shows a plain note, never an alert, and opens the form once it is accepted", async () => {
  current = { code: "SCHEDULE_ACCEPTANCE_REQUIRED" };
  await settle();
  expect(alerts()).toEqual([]);
  expect(shownText()).toContain(ACCEPT_FIRST_MESSAGE);
  expect(shownText()).not.toContain("Loading payment schedule…");
  expect(button("Set payment schedule")).toBeUndefined();
  current = { ...view("rev-a"), schedule: null };
  await vi.advanceTimersByTimeAsync(30_000);
  await settle();
  expect(shownText()).not.toContain(ACCEPT_FIRST_MESSAGE);
  expect(button("Set payment schedule")).toBeDefined();
});
