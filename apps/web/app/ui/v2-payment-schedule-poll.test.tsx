import * as React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TaskConfirmation, V2PaymentSchedule } from "./v2-payment-schedule";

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
  useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
    const at = rt.at++;
    const slot = rt.slots[at];
    if (!changed(slot, deps)) return;
    rt.slots[at] = { deps, cleanup: slot?.cleanup };
    rt.effects.push(() => { slot?.cleanup?.(); rt.slots[at]!.cleanup = effect(); });
  },
}));

const jobId = "00000000-0000-4000-8000-000000000001";
const view = (revision: string) => ({ jobId, quoteRevisionId: "quote-1", acceptedTotal: "1000.00", basis: "net",
  environment: "synthetic_demo", realExternalActions: 0,
  tasks: [{ scopeItemId: "s1", taskKey: "fit", variationRevisionId: revision,
    extra: { description: `Fit windows (${revision})`, quantity: "1", unit: "item" } }],
  schedule: { version: 1, extrasBeforeSchedule: "0.00", extrasSinceSchedule: "0.00", unscheduledExtras: "0.00",
    stages: [{ label: "Windows", amount: "300.00", trigger: { kind: "task", scopeItemId: "s1", taskKey: "fit" },
      status: "planned", frozen: false, triggerRemoved: false, drafts: [] }] } });
let current = view("rev-a");
const posts: Record<string, unknown>[] = [];
const request = vi.fn<typeof fetch>(async (_url, init) => {
  if (init?.method === "POST") {
    posts.push(JSON.parse(String(init.body)));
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
const poll = async (revision: string) => { current = view(revision); await vi.advanceTimersByTimeAsync(30_000); await settle(); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", request);
  rt.slots = []; rt.effects = []; posts.length = 0; current = view("rev-a");
});
afterEach(() => {
  rt.slots.forEach(slot => typeof slot.cleanup === "function" && slot.cleanup());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("PS-04: a poll that brings a re-approved extra holds the confirmation until it is checked, then posts the checked revision", async () => {
  await settle();
  expect(button("Confirm task done")?.props.disabled).toBe(false);
  expect(alerts()).toEqual([]);

  // Poll: the extra was approved again (revision B). The shown revision stays A, and Confirm is held.
  await poll("rev-b");
  expect(alerts().join(" ")).toContain("approved again since you opened the schedule");
  expect(button("Confirm task done")?.props.disabled).toBe(true);
  (button("Confirm task done")!.props.onClick as () => void)();
  await settle();
  expect(posts, "a held confirmation posts nothing, even if pressed").toEqual([]);

  // The builder checks the new work; only then is B the revision Confirm names.
  (button("I've checked the new work")!.props.onClick as () => void)();
  await settle();
  expect(button("Confirm task done")?.props.disabled).toBe(false);
  expect(alerts()).toEqual([]);
  (button("Confirm task done")!.props.onClick as () => void)();
  await settle();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ version: "payment-schedule-task-done.v1", scopeItemId: "s1", taskKey: "fit",
    variationRevisionId: "rev-b", expectedVersion: 1 });

  // A later approval (revision C) holds the button again.
  await poll("rev-c");
  expect(alerts().join(" ")).toContain("approved again since you opened the schedule");
  expect(button("Confirm task done")?.props.disabled).toBe(true);
  expect(posts).toHaveLength(1);
});
