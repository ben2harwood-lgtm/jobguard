import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlanClashWarning } from "./plan-clash-warning";
import { WorkPlan } from "./work-plan";

// V2-E5A-3: the real Plan card on a small hook runtime that, like React, reruns an effect or a callback
// only when its dependencies change. That lets these tests count the card's reads across re-renders.
type Slot = { deps?: readonly unknown[]; cleanup?: void | (() => void); fn?: unknown; value?: unknown; current?: unknown };
const rt = vi.hoisted(() => ({ slots: [] as Slot[], at: 0, effects: [] as Array<() => void> }));
const changed = (slot: Slot | undefined, deps: readonly unknown[]) =>
  !slot?.deps || deps.length !== slot.deps.length || deps.some((dep, index) => !Object.is(dep, slot.deps![index]));
vi.mock("react", async original => ({ ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const at = rt.at++;
    rt.slots[at] ??= { value: initial };
    const slot = rt.slots[at]!;
    return [slot.value, (next: unknown) => { slot.value = typeof next === "function" ? next(slot.value) : next; }];
  },
  useRef: (initial: unknown) => { const at = rt.at++; return rt.slots[at] ??= { current: initial }; },
  useCallback: (fn: unknown, deps: readonly unknown[]) => {
    const at = rt.at++;
    if (changed(rt.slots[at], deps)) rt.slots[at] = { fn, deps };
    return rt.slots[at]!.fn;
  },
  useEffect: (effect: () => void | (() => void), deps: readonly unknown[]) => {
    const at = rt.at++;
    const slot = rt.slots[at];
    if (!changed(slot, deps)) return;
    rt.slots[at] = { deps, cleanup: slot?.cleanup };
    rt.effects.push(() => { slot?.cleanup?.(); rt.slots[at]!.cleanup = effect(); });
  },
}));

const jobId = "00000000-0000-4000-8000-000000000001";
const scopeItemId = "00000000-0000-4000-8000-000000000010";
const planPath = `/api/v2-backend/jobs/${jobId}/work-plan`;
const clashPath = `/api/v2-backend/jobs/${jobId}/plan-clashes`;
const day = "2027-03-01";
const task = (key: string, title: string, position: number) => ({ key, title, scopeItemId, trade: "Tiling", position,
  durationMinutes: 60, scheduledDate: day, assignee: null });
const plan = { state: "draft", quoteRevisionId: "rev-1", version: 1, acceptanceCancelled: false, unplanned: [],
  tasks: [task("tile", "Tile walls", 1), task("grout", "Grout walls", 2)], changes: { added: [], changed: [], removed: [] } };
const clashes = { version: "v2-plan-clashes.v1", jobId, tasks: plan.tasks.map(row => ({ scopeItemId, taskKey: row.key,
  scheduledDate: day, clashes: [{ jobTitle: "Bathroom refit", scheduledDate: day }] })) };

const request = vi.fn<typeof fetch>();
const reads = (path: string) => request.mock.calls.filter(([url, init]) => url === path && !init?.method).length;
let tree: React.ReactNode = null;
// Each task's warning is mounted (called) too, so a read it made would be counted.
function elements(node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return [];
  const inner = node.type === PlanClashWarning ? PlanClashWarning(node.props as Parameters<typeof PlanClashWarning>[0]) : node.props.children;
  return [node as React.ReactElement<Record<string, unknown>>, ...elements(inner)];
}
const text = (node: React.ReactNode): string => Array.isArray(node) ? node.map(text).join("")
  : React.isValidElement<{ children?: React.ReactNode }>(node) ? text(node.props.children) : node == null || typeof node === "boolean" ? "" : String(node);
/** Render, run the effects whose dependencies changed, and repeat until reads settle. */
async function settle() {
  for (let pass = 0; pass < 8; pass++) {
    rt.at = 0;
    tree = WorkPlan({ jobId });
    rt.effects.splice(0).forEach(run => run());
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
const shown = () => elements(tree);
const warnings = () => shown().filter(node => node.props["data-testid"] === "plan-clash-warning").length;
const editButton = () => shown().find(node => node.props["aria-label"] === "Edit task Tile walls");
const titles = () => shown().filter(node => node.type === "h3").map(node => text(node.props.children as React.ReactNode));
const form = () => shown().find(node => typeof node.props.save === "function");
const alerts = () => shown().filter(node => node.props.role === "alert");
const statuses = () => shown().filter(node => node.props.role === "status").map(node => text(node.props.children as React.ReactNode));
async function returnToPage() {
  window.dispatchEvent(new Event("focus"));
  document.dispatchEvent(new Event("visibilitychange")); // the same return: both events arrive together
  await new Promise(resolve => setTimeout(resolve, 60));
  await settle();
}

beforeEach(() => {
  rt.slots = []; rt.at = 0; rt.effects = []; request.mockReset();
  vi.stubGlobal("React", React);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("fetch", request);
});
afterEach(() => { rt.slots.forEach(slot => typeof slot.cleanup === "function" && slot.cleanup()); vi.unstubAllGlobals(); });

describe("V2-E5A-3 Plan card on return", () => {
  it("makes one clash read per plan read, for a mounted card of two tasks, and one more for one return", async () => {
    request.mockImplementation(async url => Response.json(url === clashPath ? clashes : plan));
    await settle();
    expect(reads(planPath)).toBe(1);
    expect(reads(clashPath)).toBe(1);
    expect(warnings()).toBe(2);

    await returnToPage(); // the plan is read again at the same version
    expect(reads(planPath)).toBe(2);
    expect(reads(clashPath)).toBe(2);
    expect(warnings()).toBe(2);
  });

  it("keeps an open task form and what was typed when the re-read on return fails, and recovers on the next return", async () => {
    request.mockImplementation(async url => Response.json(url === clashPath ? clashes : plan));
    await settle();
    (shown().find(node => node.props["aria-label"] === "Edit task Tile walls")!.props.onClick as () => void)();
    await settle();
    const opened = form();
    expect(opened).toBeDefined();

    request.mockImplementation(async url => url === clashPath ? Response.json(clashes)
      : Response.json({ code: "SERVICE_UNAVAILABLE" }, { status: 503 }));
    await returnToPage();
    // The same form element stays mounted, so its uncontrolled fields keep what was typed.
    expect(form()?.key).toBe(opened!.key);
    expect(form()?.props.task).toBe(opened!.props.task);
    expect(alerts()).toEqual([]);
    expect(statuses()).toContain("The plan could not be refreshed and may be out of date. Reload the page to see the latest.");
    expect(warnings()).toBe(0); // the old answer is for days that may have changed

    request.mockImplementation(async url => Response.json(url === clashPath ? clashes : { ...plan, version: 2 }));
    await returnToPage();
    expect(form()).toBeDefined();
    expect(statuses()).not.toContain("The plan could not be refreshed and may be out of date. Reload the page to see the latest.");
    expect(warnings()).toBe(2);

    // Saving still sends the version the form opened on.
    request.mockImplementation(async (url, init) => init?.method ? Response.json({ saved: true })
      : Response.json(url === clashPath ? clashes : { ...plan, version: 3 }));
    (form()!.props.save as (changes: object) => void)({ trade: "Joinery" });
    await settle();
    const [, init] = request.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(String(init!.body)).expectedVersion).toBe(1);
  });

  it("does not let a clash read still in flight bring back an old warning after a failed re-read", async () => {
    let answerOld!: (response: Response) => void;
    request.mockImplementation(async url => url === clashPath
      ? new Promise<Response>(resolve => { answerOld = resolve; }) : Response.json(plan));
    await settle();
    expect(reads(clashPath)).toBe(1);

    request.mockImplementation(async () => Response.json({ code: "SERVICE_UNAVAILABLE" }, { status: 503 }));
    await returnToPage();
    answerOld(Response.json(clashes));
    await settle();
    expect(warnings()).toBe(0);
  });

  it("clears the plan and any open form when the re-read on return is refused, and keeps no warning", async () => {
    for (const [status, code] of [[401, "UNAUTHENTICATED"], [404, "NOT_FOUND"]] as const) {
      rt.slots = []; request.mockReset();
      request.mockImplementation(async url => Response.json(url === clashPath ? clashes : plan));
      await settle();
      (editButton()!.props.onClick as () => void)();
      await settle();
      expect(form()).toBeDefined();

      request.mockImplementation(async () => Response.json({ code }, { status }));
      await returnToPage();
      expect(form(), code).toBeUndefined();
      expect(titles(), code).toEqual([]);
      expect(warnings(), code).toBe(0);
      expect(alerts().map(node => text(node.props.children as React.ReactNode)).join(""), code).toContain("The plan could not open.");
      expect(statuses(), code).not.toContain("The plan could not be refreshed and may be out of date. Reload the page to see the latest.");
      rt.slots.forEach(slot => typeof slot.cleanup === "function" && slot.cleanup());
    }
  });

  it("unlocks a plan whose first read failed once a later read on return succeeds", async () => {
    request.mockImplementation(async url => url === clashPath ? Response.json(clashes)
      : Response.json({ code: "SERVICE_UNAVAILABLE" }, { status: 503 }));
    await settle();
    expect(alerts()).toHaveLength(1);

    request.mockImplementation(async url => Response.json(url === clashPath ? clashes : plan));
    await returnToPage();
    expect(alerts()).toEqual([]);
    expect(titles()).toEqual(["1. Tile walls", "2. Grout walls"]);
    expect(editButton()!.props.disabled).toBeFalsy();
  });

  it("hides a clash answer for the previous crew member while the reassigned plan's check is still pending", async () => {
    request.mockImplementation(async url => Response.json(url === clashPath ? clashes : plan));
    await settle();
    expect(warnings()).toBe(2);

    // Same day, same task keys, another crew member: the old answer would still match by scope item, key and day.
    const reassigned = { ...plan, version: 2, tasks: plan.tasks.map(row => ({ ...row, assigneeRef: "00000000-0000-4000-8000-000000000099" })) };
    let answerNew!: (response: Response) => void;
    request.mockImplementation(async url => url === clashPath
      ? new Promise<Response>(resolve => { answerNew = resolve; }) : Response.json(reassigned));
    await returnToPage();
    expect(warnings()).toBe(0);

    answerNew(Response.json({ ...clashes, tasks: [] }));
    await settle();
    expect(warnings()).toBe(0);
  });
});
