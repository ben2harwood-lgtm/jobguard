import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

// Outside review (Neon, fa34a1dc): a phone draft that can't be read must not keep the form disabled, and phone drafts
// belong to V2 pages only.
const hooks = vi.hoisted(() => ({
  cursor: 0, cells: [] as unknown[], effects: [] as (() => void | (() => void))[],
  useState(initial: unknown) {
    const index = hooks.cursor++;
    if (!(index in hooks.cells)) hooks.cells[index] = initial;
    return [hooks.cells[index], (value: unknown) => { hooks.cells[index] = value; }];
  },
  useRef(initial: unknown) {
    const index = hooks.cursor++;
    if (!(index in hooks.cells)) hooks.cells[index] = { current: initial };
    return hooks.cells[index];
  },
  useEffect(effect: () => void | (() => void)) {
    const index = hooks.cursor++;
    if (!(index in hooks.cells)) { hooks.cells[index] = true; hooks.effects.push(effect); }
  },
}));
vi.mock("react", async original => ({ ...await original<typeof React>(), ...hooks }));
import * as phone from "./phone-store";
import { PhoneProvider, usePhoneDraft } from "./phone-capture";
import type { PhoneStore } from "./phone-store";

beforeEach(() => { hooks.cursor = 0; hooks.cells = []; hooks.effects = []; });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const schema = z.strictObject({ text: z.string() });
function run(store: PhoneStore, value: { text: string } | null) {
  hooks.cursor = 0;
  const result = usePhoneDraft(store, "note", schema, value, () => undefined);
  const effects = hooks.effects.splice(0); for (const effect of effects) effect();
  return result;
}
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

it("opens the form when the saved draft can't be read, and never writes over it", async () => {
  const edit = vi.fn(async () => undefined);
  const store = { read: vi.fn(async () => { throw new Error("storage refused"); }), edit } as unknown as PhoneStore;
  expect(run(store, null).loading).toBe(true);
  await flush();
  const after = run(store, { text: "typed after the failure" });
  expect(after.loading).toBe(false);
  expect(after.notice).not.toBe("");
  expect(after.name).toBeUndefined(); // so a Save queues without clearing the unread draft
  await flush(); run(store, { text: "typed after the failure" });
  expect(edit).not.toHaveBeenCalled();
});

it("still holds the form while the draft is being read, then opens it", async () => {
  let finish: (saved: unknown) => void = () => undefined;
  const store = { read: vi.fn(() => new Promise(resolve => { finish = resolve; })), edit: vi.fn(async () => undefined) } as unknown as PhoneStore;
  expect(run(store, null).loading).toBe(true);
  await flush(); expect(run(store, null).loading).toBe(true);
  finish(null); await flush();
  const opened = run(store, null);
  expect(opened.loading).toBe(false); expect(opened.name).toBe("note");
});

it("keeps the refusal notice until the last refused capture disappears", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("window", { addEventListener: vi.fn(), setInterval: vi.fn() });
  const items = ["first", "last"].map(name => ({ name, kind: "note", code: "NOT_FOUND" }));
  let refresh = () => {};
  vi.spyOn(phone, "phoneStore").mockImplementation((_session, _tenant, report, changed) => {
    refresh = changed!;
    return { send: () => report(phone.heldMessage), refused: async () => [...items] } as unknown as PhoneStore;
  });
  function render() {
    hooks.cursor = 0;
    return renderToStaticMarkup(<PhoneProvider session="page" tenant="firm">Job</PhoneProvider>);
  }
  render();
  for (const effect of hooks.effects.splice(0)) effect();
  await flush();
  expect(render()).toContain("It is listed below.");
  items.pop(); refresh(); await flush();
  expect(render()).toContain("It is listed below.");
  items.pop(); refresh(); await flush();
  expect(render()).not.toContain("It is listed below.");
});

// Outside review (Neon, 35ed304b): the V2 pilot's routes refuse phone captures, so only a page whose server takes them
// (the layout's PhoneCaptureRoute) gets the phone store. V2 alone is not enough.
it("only wraps pages whose server takes phone captures in the phone store", async () => {
  vi.resetModules(); vi.stubGlobal("React", await vi.importActual<typeof React>("react"));
  vi.doMock("react", async () => ({ ...await vi.importActual<typeof React>("react") }));
  vi.doMock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }) }));
  vi.doMock("../(designed)/guide-bar", () => ({ GuideBar: () => null }));
  vi.doMock("./phone-capture", async () => ({ ...await vi.importActual<object>("./phone-capture"),
    PhoneProvider: ({ children }: { children: React.ReactNode }) => React.createElement("div", { "data-phone": "on" }, children) }));
  const { V2CloseOutRoute } = await import("./close-out-route.js");
  const { PhoneCaptureRoute } = await import("./phone-capture.js");
  const { Shell } = await import("../(designed)/designed-ui.js");
  const workspace = { tenantId: "firm", pending: 0, session: { linkedCompany: true, pageSession: "page",
    principal: { displayName: "Fictional Builder" }, tenants: [{ id: "firm", name: "Fictional Firm" }] } };
  const shell = () => React.createElement(Shell as React.FC<Record<string, unknown>>,
    { workspace, title: "Today", subtitle: "", active: "today", children: React.createElement("p", null, "page") });
  expect(renderToStaticMarkup(shell())).not.toContain('data-phone="on"');
  expect(renderToStaticMarkup(React.createElement(V2CloseOutRoute, null, shell()))).not.toContain('data-phone="on"');
  expect(renderToStaticMarkup(React.createElement(V2CloseOutRoute, null, React.createElement(PhoneCaptureRoute, null, shell()))))
    .toContain('data-phone="on"');
});

it("a V2 pilot job page gets no phone capture, and a practice page does", async () => {
  vi.resetModules(); vi.stubGlobal("React", await vi.importActual<typeof React>("react"));
  vi.doMock("react", async () => ({ ...await vi.importActual<typeof React>("react") }));
  vi.doMock("./phone-capture", async () => ({ ...await vi.importActual<object>("./phone-capture"),
    PhoneCaptureRoute: ({ children }: { children: React.ReactNode }) => React.createElement("div", { "data-capture": "on" }, children) }));
  vi.doMock("./phone-install", () => ({ PhoneInstall: ({ children }: { children: React.ReactNode }) => children }));
  const DesignedLayout = (await import("../(designed)/layout.js")).default as unknown as React.FC<{ children: React.ReactNode }>;
  const page = () => renderToStaticMarkup(React.createElement(DesignedLayout, null, React.createElement("p", null, "job")));
  try {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    expect(page()).not.toContain('data-capture="on"');
    vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
    expect(page()).toContain('data-capture="on"');
  } finally { vi.unstubAllEnvs(); }
});
