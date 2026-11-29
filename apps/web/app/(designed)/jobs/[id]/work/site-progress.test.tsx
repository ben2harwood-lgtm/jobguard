import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SiteProgress, doneCount, type SiteProgressView } from "./site-progress";

// Same harness as the Plan card's tests: persistent hook slots and collected effects.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], slot: 0, effects: [] as Array<() => void | (() => void)>, collecting: true }));
vi.mock("react", async original => ({ ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const slot = hooks.slot++;
    if (!(slot in hooks.values)) hooks.values[slot] = initial;
    return [hooks.values[slot], (value: unknown) => { hooks.values[slot] = typeof value === "function" ? value(hooks.values[slot]) : value; }];
  },
  useRef: (initial: unknown) => {
    const slot = hooks.slot++;
    if (!(slot in hooks.values)) hooks.values[slot] = { current: initial };
    return hooks.values[slot];
  },
  useCallback: (fn: unknown) => fn,
  useEffect: (effect: () => void | (() => void)) => { if (hooks.collecting) hooks.effects.push(effect); },
}));

const jobId = "00000000-0000-4000-8000-000000000001";
const path = `/api/v2-backend/jobs/${jobId}/site-progress`;
const item = (n: number, stage: "not_started" | "complete", proofItem = false) => ({
  scopeItemId: `00000000-0000-4000-8000-00000000001${n}`, description: `Item ${n}`, stage, revision: stage === "complete" ? 2 : 0, proofItem });
const view = (items: ReturnType<typeof item>[]): SiteProgressView => ({ jobId, live: true, items,
  allComplete: items.every(row => row.stage === "complete") });

const request = vi.fn<typeof fetch>();
let cleanups: Array<() => void> = [];
function render() { hooks.slot = 0; return SiteProgress({ jobId }); }
function elements(node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return [];
  return [node as React.ReactElement<Record<string, unknown>>, ...elements(node.props.children)];
}
const text = (node: React.ReactNode): string => Array.isArray(node) ? node.map(text).join("")
  : React.isValidElement<{ children?: React.ReactNode }>(node) ? text(node.props.children) : node == null || typeof node === "boolean" ? "" : String(node);
const buttons = () => elements(render()).filter(node => node.type === "button");
async function mount() {
  render(); hooks.collecting = false;
  cleanups = hooks.effects.map(effect => effect()).filter((cleanup): cleanup is () => void => typeof cleanup === "function");
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
}

beforeEach(() => {
  hooks.values = []; hooks.effects = []; hooks.collecting = true; request.mockReset();
  vi.stubGlobal("React", React); vi.stubGlobal("window", new EventTarget()); vi.stubGlobal("fetch", request);
});
afterEach(() => { cleanups.forEach(cleanup => cleanup()); cleanups = []; vi.unstubAllGlobals(); });

describe("Site work card (V2-C5)", () => {
  it("offers Mark done for each unfinished item except the proof item, which waits for its photo", async () => {
    request.mockResolvedValueOnce(Response.json(view([item(1, "not_started", true), item(2, "not_started"), item(3, "complete")])));
    await mount();
    await vi.waitFor(() => expect(buttons().map(node => node.props["aria-label"])).toEqual(["Mark done: Item 2"]));
    expect(text(render())).toContain("1 of 3 done");
    expect(text(render())).toContain("done with its proof photo");
  });

  it("marks one item done with its revision and shows the saved answer", async () => {
    request.mockResolvedValueOnce(Response.json(view([item(1, "complete", true), item(2, "not_started")])));
    await mount();
    await vi.waitFor(() => expect(buttons()).toHaveLength(1));
    const finished = view([item(1, "complete", true), item(2, "complete")]);
    // The POST answer, then the re-read the card's own change event asks for.
    request.mockResolvedValueOnce(Response.json(finished)).mockResolvedValueOnce(Response.json(finished));
    (buttons()[0]!.props.onClick as () => void)();
    await vi.waitFor(() => expect(text(render())).toContain("All site work done"));
    const posts = request.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posts).toHaveLength(1);
    const [url, init] = posts[0]!;
    expect(url).toBe(path);
    expect(JSON.parse(String(init!.body))).toEqual({ version: "v2-site-progress-command.v1", scopeItemId: item(2, "not_started").scopeItemId, expectedRevision: 0 });
    expect(buttons()).toHaveLength(0);
  });

  it("shows nothing for a job that is not live yet", async () => {
    request.mockResolvedValueOnce(Response.json({ ...view([item(1, "not_started")]), live: false }));
    await mount();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(render()).toBeNull();
  });

  it("counts finished items", () => {
    expect(doneCount(view([item(1, "complete"), item(2, "not_started")]))).toBe(1);
  });
});
