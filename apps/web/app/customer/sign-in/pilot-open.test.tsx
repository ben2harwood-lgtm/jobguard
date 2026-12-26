import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PilotOpenQuote from "./pilot-open";
import { EXPIRED } from "../quote/pilot-quote";

const hooks = vi.hoisted(() => ({
  cursor: 0, cells: [] as unknown[], effects: [] as (() => void)[],
  useState(initial: unknown) {
    const index = hooks.cursor++;
    if (!(index in hooks.cells)) hooks.cells[index] = initial;
    return [hooks.cells[index], (value: unknown) => { hooks.cells[index] = value; }];
  },
  useEffect(effect: () => void) {
    const index = hooks.cursor++;
    if (!(index in hooks.cells)) { hooks.cells[index] = true; hooks.effects.push(effect); }
  },
}));
vi.mock("react", async original => ({ ...await original<typeof React>(), ...hooks }));
vi.mock("../quote/pilot-quote.module.css", () => ({ default: new Proxy({}, { get: (_t, key) => String(key) }) }));
const location = { hash: "#t1/job-1/c1/SECRET", replace: vi.fn() }, history = { replaceState: vi.fn() };
beforeEach(() => { hooks.cursor = 0; hooks.cells = []; hooks.effects = []; location.replace.mockReset(); history.replaceState.mockReset(); vi.stubGlobal("React", React); vi.stubGlobal("window", { location, history }); });
afterEach(() => vi.unstubAllGlobals());
type Node = React.ReactElement<{ children?: React.ReactNode; onClick?: () => void }>;
function buttons(tree: React.ReactNode): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(buttons);
  if (!React.isValidElement<Node["props"]>(tree)) return [];
  return tree.type === "button" ? [tree] : buttons(tree.props.children);
}
const render = () => { hooks.cursor = 0; return PilotOpenQuote(); };
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
function mount() { render(); hooks.effects.splice(0).forEach(effect => effect()); return render(); }

it("takes the secret out of the address bar, then one tap opens the quote", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true })));
  const tree = mount();
  expect(history.replaceState).toHaveBeenCalledWith(null, "", "/customer/sign-in");
  expect(renderToStaticMarkup(tree)).not.toMatch(/sign in|sign-in|signed|practice|SECRET/iu);
  buttons(tree)[0]!.props.onClick!(); await settle();
  expect(JSON.parse((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body as string)).toEqual({ version: "customer-signin.v1", tenantId: "t1", jobId: "job-1", customerId: "c1", token: "SECRET" });
  expect(location.replace).toHaveBeenCalledWith("/customer/quote?job=job-1");
});

it("says the link has expired when it no longer opens", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 401 })));
  buttons(mount())[0]!.props.onClick!(); await settle();
  const html = renderToStaticMarkup(render());
  expect(html).toContain(EXPIRED);
  expect(buttons(render())).toHaveLength(0);
  expect(location.replace).not.toHaveBeenCalled();
});

it("CW-47 extras: a link ending in /extra opens the one extra, with no sign-in wording", async () => {
  location.hash = "#t1/job-1/c1/SECRET/extra";
  try {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true })));
    const tree = mount();
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("An extra for your job");
    expect(html).not.toMatch(/sign in|sign-in|signed|practice|SECRET/iu);
    buttons(tree)[0]!.props.onClick!(); await settle();
    expect(JSON.parse((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body as string)).toEqual({ version: "customer-signin.v1", tenantId: "t1", jobId: "job-1", customerId: "c1", token: "SECRET" });
    expect(location.replace).toHaveBeenCalledWith("/customer/extras?job=job-1");
  } finally { location.hash = "#t1/job-1/c1/SECRET"; }
});

it("CW-47 Friday: a link ending in /friday opens the week's update; any other ending opens nothing", async () => {
  location.hash = "#t1/job-1/c1/SECRET/friday";
  try {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true })));
    const tree = mount();
    const html = renderToStaticMarkup(tree);
    expect(html).toContain("Your Friday update");
    expect(html).not.toMatch(/sign in|sign-in|signed|practice|SECRET/iu);
    buttons(tree)[0]!.props.onClick!(); await settle();
    expect(location.replace).toHaveBeenCalledWith("/customer/friday?job=job-1");
    location.hash = "#t1/job-1/c1/SECRET/elsewhere"; hooks.cells = []; hooks.effects = [];
    expect(buttons(mount())).toHaveLength(0);
  } finally { location.hash = "#t1/job-1/c1/SECRET"; }
});

it("outside review P2: a server outage keeps the link so the customer can try again", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503 })));
  buttons(mount())[0]!.props.onClick!(); await settle();
  const html = renderToStaticMarkup(render());
  expect(html).not.toContain(EXPIRED);
  expect(buttons(render())).toHaveLength(1);
});
