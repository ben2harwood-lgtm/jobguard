import * as React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AfternoonCheck } from "./afternoon-check";
import { Measurements } from "./measurements";

// Exercise the two cards' save and refresh handlers without a browser.
const hooks = vi.hoisted(() => ({ values: [] as unknown[], slot: 0, effects: [] as Array<() => void | (() => void)> }));
vi.mock("react", async original => ({ ...(await original<typeof import("react")>()),
  useState(initial: unknown) {
    const slot = hooks.slot++;
    if (!(slot in hooks.values)) hooks.values[slot] = initial;
    return [hooks.values[slot], (value: unknown) => { hooks.values[slot] = value; }];
  },
  useRef: (current: unknown) => ({ current }),
  useCallback: (fn: unknown) => fn,
  useEffect: (effect: () => void | (() => void)) => hooks.effects.push(effect),
}));
vi.mock("../../../designed-ui", () => ({ Card: "section", Empty: "p", Note: "p", Tag: "span", shortDate: String,
  // v2/main: Tomorrow also re-reads when the builder returns to the tab; the tests here drive saves only.
  onTabReturn: () => () => undefined }));

function elements(node: React.ReactNode): React.ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<{ children?: React.ReactNode }>(node)) return [];
  return [node as React.ReactElement<Record<string, unknown>>, ...elements(node.props.children)];
}

afterEach(() => { hooks.values = []; hooks.effects = []; vi.unstubAllGlobals(); });

it.each([200, 409])("AC-01 refreshes only this job's Tomorrow on a successful measurement POST (%i)", async status => {
  const jobId = "00000000-0000-4000-8000-000000000001";
  const row = { scopeItemId: "00000000-0000-4000-8000-000000000002", version: 0, measurement: null };
  const calls: string[] = [];
  const path = `/api/v2-backend/jobs/${jobId}`;
  vi.stubGlobal("React", React);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(`${init.method ?? "GET"} ${url}`);
    if (url.endsWith("/afternoon-check")) return Response.json({});
    if (init.method === "POST") return Response.json(status === 200 ? {} : { code: "MEASUREMENT_VERSION_CONFLICT" }, { status });
    if (calls.includes(`POST ${path}/measurements`)) throw new Error("The list refresh failed after the save");
    return Response.json({ items: [row] });
  });
  function render() {
    hooks.slot = 0;
    const tree = Measurements({ jobId });
    AfternoonCheck({ jobId });
    AfternoonCheck({ jobId: "other-job" });
    return elements(tree);
  }
  render();
  const cleanups = hooks.effects.splice(0).map(effect => effect());
  try {
    await vi.waitFor(() => expect(render().some(node => node.type === "button")).toBe(true));
    expect(calls.filter(call => call.endsWith("/afternoon-check"))).toHaveLength(2);
    calls.length = 0;
    const edit = render().find(node => node.type === "button")!;
    (edit.props.onClick as () => void)();
    const form = render().find(node => typeof node.props.save === "function")!;
    (form.props.save as (quantity: string, unit: string) => void)("6", "m²");
    await vi.waitFor(() => expect(render().some(node => node.props.role === "alert")).toBe(true));
    expect(calls).toEqual(status === 200
      ? [`POST ${path}/measurements`, `GET ${path}/afternoon-check`, `GET ${path}/measurements`]
      : [`POST ${path}/measurements`]);
  } finally { cleanups.forEach(cleanup => cleanup?.()); }
});
