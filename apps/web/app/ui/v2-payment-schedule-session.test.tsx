import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULTS_SWITCHED_MESSAGE, sameSession, V2PaymentSchedule } from "./v2-payment-schedule";

// Q147 outside review (V6): a payment schedule never takes a default deposit read for another account signed in in
// another tab. The schedule read and the defaults read each name their session; the deposit is used only when they match.
const hooks = vi.hoisted(() => {
  let cursor = 0;
  const slots: { value?: unknown; current?: unknown; deps?: readonly unknown[]; cleanup?: (() => void) | undefined }[] = [];
  const effects: (() => void)[] = [];
  return {
    reset() { for (const slot of slots) slot?.cleanup?.(); cursor = 0; slots.length = 0; effects.length = 0; },
    render() { cursor = 0; },
    effects() { while (effects.length) effects.shift()!(); },
    useState(initial: unknown) {
      const index = cursor++;
      slots[index] ??= { value: typeof initial === "function" ? (initial as () => unknown)() : initial };
      return [slots[index]!.value, (value: unknown) => {
        slots[index]!.value = typeof value === "function" ? (value as (old: unknown) => unknown)(slots[index]!.value) : value;
      }];
    },
    useRef(initial: unknown) { return slots[cursor++] ??= { current: initial }; },
    // Main's undo bar (CW-35, merged at the catch-up) takes its callbacks from useCallback: keep the latest function.
    useCallback(fn: unknown) { const slot = slots[cursor++] ??= {}; slot.value = fn; return fn; },
    useEffect(fn: () => (() => void) | void, deps: readonly unknown[]) {
      const index = cursor++, old = slots[index];
      if (!old?.deps || !deps.every((v, i) => Object.is(v, old.deps![i]))) {
        slots[index] = { deps };
        effects.push(() => { old?.cleanup?.(); slots[index]!.cleanup = fn() || undefined; });
      }
    },
  };
});
vi.mock("react", async importOriginal => { const real = await importOriginal<typeof React>(); return { ...real, ...hooks, default: { ...real, ...hooks } }; });

const jobId = "19000000-0000-4000-8000-000000000001";
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function render() { hooks.render(); const tree = V2PaymentSchedule({ jobId }); hooks.effects(); return tree; }
function server(scheduleSession: string | undefined, defaultsSession: string | undefined) {
  return vi.fn(async (input: string) => {
    if (input === "/api/v2-backend/firm/defaults") return { ok: true, status: 200,
      json: async () => ({ defaults: { depositBasisPoints: 2500 }, ...(defaultsSession ? { session: defaultsSession } : {}) }) };
    if (input === `/api/jobs/${jobId}/payment-schedule`) return { ok: true, status: 200,
      json: async () => ({ quoteRevisionId: "19000000-0000-4000-8000-000000000002", acceptedTotal: "1000.00", schedule: null, tasks: [],
        ...(scheduleSession ? { session: scheduleSession } : {}) }) };
    throw new Error(`unexpected ${input}`);
  });
}
const markup = () => renderToStaticMarkup(render() as React.ReactElement);
const submit = (html: string) => /<button type="submit"([^>]*)>([^<]*)</u.exec(html);

beforeEach(() => { vi.stubGlobal("React", React); vi.stubGlobal("window", { addEventListener() {}, removeEventListener() {} }); vi.stubGlobal("crypto", { randomUUID: () => "19000000-0000-4000-8000-0000000000ff" }); });
afterEach(() => { hooks.reset(); vi.unstubAllGlobals(); });

it("the same session: the firm's 25% deposit starts the new schedule", async () => {
  vi.stubGlobal("fetch", server("session-a", "session-a"));
  render(); await tick(); await tick();
  const html = markup();
  expect(html).toContain('value="25"');
  expect(html).not.toContain(DEFAULTS_SWITCHED_MESSAGE);
  expect(submit(html)![1]).not.toContain("disabled");
});

for (const [name, schedule, defaults] of [
  ["the defaults were read for another account", "session-a", "session-b"],
  ["the defaults answer names no session", "session-a", undefined],
  ["the schedule read names no session", undefined, "session-a"],
] as const) {
  it(`${name}: the usual stages, said out loud, and Save waits for a reload`, async () => {
    vi.stubGlobal("fetch", server(schedule, defaults));
    render(); await tick(); await tick();
    const html = markup();
    expect(html).not.toContain('value="25"');
    expect(html).toContain('value="30"');
    expect(html).toContain(DEFAULTS_SWITCHED_MESSAGE.replaceAll("'", "&#x27;"));
    expect(submit(html)![1]).toContain("disabled");
  });
}

it("sameSession needs two equal, non-empty session names", () => {
  expect(sameSession("a", "a")).toBe(true);
  for (const [a, b] of [["a", "b"], ["", ""], [undefined, undefined], [null, "a"], ["a", undefined]] as const) expect(sameSession(a, b)).toBe(false);
});

// Outside review (X3): the account can change on any later read, not only the first, and with no default deposit too.
function liveServer(state: { schedule: string; defaults: string; deposit: number | null; revision: string }) {
  return vi.fn(async (input: string) => {
    if (input === "/api/v2-backend/firm/defaults") return { ok: true, status: 200,
      json: async () => ({ defaults: { depositBasisPoints: state.deposit }, session: state.defaults }) };
    if (input === `/api/jobs/${jobId}/payment-schedule`) return { ok: true, status: 200,
      json: async () => ({ quoteRevisionId: state.revision, acceptedTotal: "1000.00", schedule: null, tasks: [], session: state.schedule }) };
    throw new Error(`unexpected ${input}`);
  });
}
type Node = { type?: unknown; props?: { children?: unknown; onClick?: () => void } };
function find(node: unknown, test: (node: Node) => boolean): Node | undefined {
  if (Array.isArray(node)) { for (const child of node) { const hit = find(child, test); if (hit) return hit; } return undefined; }
  if (!node || typeof node !== "object") return undefined;
  const element = node as Node;
  return test(element) ? element : find(element.props?.children, test);
}
const text = (node: Node) => [node.props?.children].flat().join("");
const switchedOut = (html: string) => {
  expect(html).not.toContain('value="25"');
  expect(html).not.toContain('value="75"');
  expect(html).toContain(DEFAULTS_SWITCHED_MESSAGE.replaceAll("'", "&#x27;"));
  expect(submit(html)![1]).toContain("disabled");
};
const revision1 = "19000000-0000-4000-8000-000000000002", revision2 = "19000000-0000-4000-8000-000000000003";

it("the defaults were read for another account with no default deposit: still said, and Save waits for a reload", async () => {
  vi.stubGlobal("fetch", liveServer({ schedule: "session-a", defaults: "session-b", deposit: null, revision: revision1 }));
  render(); await tick(); await tick();
  const html = markup();
  expect(html).toContain(DEFAULTS_SWITCHED_MESSAGE.replaceAll("'", "&#x27;"));
  expect(submit(html)![1]).toContain("disabled");
});

for (const [name, revision] of [["with a new accepted quote", revision2], ["on the same quote", revision1]] as const) {
  it(`a later schedule read for another account ${name}: the deposit goes, it is said, and Save waits`, async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const state = { schedule: "session-a", defaults: "session-a", deposit: 2500 as number | null, revision: revision1 };
      vi.stubGlobal("fetch", liveServer(state));
      render(); await tick(); await tick();
      expect(markup()).toContain('value="25"');
      state.schedule = "session-b"; state.revision = revision;
      vi.advanceTimersByTime(30_000); await tick(); await tick();
      switchedOut(markup());
    } finally { vi.useRealTimers(); }
  });
}

it("stages the builder already changed don't keep another account's deposit after a later switch", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const state = { schedule: "session-a", defaults: "session-a", deposit: 2500 as number | null, revision: revision1 };
    vi.stubGlobal("fetch", liveServer(state));
    render(); await tick(); await tick();
    find(render(), node => node.type === "button" && text(node) === "Add stage")!.props!.onClick!();
    expect(markup()).toContain('value="25"');
    state.schedule = "session-b";
    vi.advanceTimersByTime(30_000); await tick(); await tick();
    switchedOut(markup());
  } finally { vi.useRealTimers(); }
});
