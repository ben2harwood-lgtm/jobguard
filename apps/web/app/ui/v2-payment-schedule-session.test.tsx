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
      json: async () => ({ quoteRevisionId: "19000000-0000-4000-8000-000000000002", acceptedTotal: "1000.00", schedule: null,
        ...(scheduleSession ? { session: scheduleSession } : {}) }) };
    throw new Error(`unexpected ${input}`);
  });
}
const markup = () => renderToStaticMarkup(render() as React.ReactElement);
const submit = (html: string) => /<button type="submit"([^>]*)>([^<]*)</u.exec(html);

beforeEach(() => { vi.stubGlobal("React", React); vi.stubGlobal("crypto", { randomUUID: () => "19000000-0000-4000-8000-0000000000ff" }); });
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
