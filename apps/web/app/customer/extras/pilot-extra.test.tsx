import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PilotCustomerExtra, { READ_FAILED, pilotExtraAnswered, pilotExtraReadProblem, pilotExtraRows, type PilotExtraView } from "./pilot-extra";
import { EXPIRED } from "../quote/pilot-quote";

// The hook harness from ../quote/pilot-quote.test.tsx: persistent hook slots, effects run by hand.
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
beforeEach(() => {
  hooks.cursor = 0; hooks.cells = []; hooks.effects = [];
  vi.stubGlobal("React", React);
  vi.stubGlobal("window", { location: { search: "?job=fictional-job" } });
  vi.stubGlobal("crypto", { randomUUID: () => "8f0b2a5c-1d3e-4f6a-9b7c-0d1e2f3a4b5c" });
});
afterEach(() => vi.unstubAllGlobals());

const extra = { id: "30eb625d-ce75-47ee-bbb8-9cfddc3a577a", revision: 2, hash: "a".repeat(64), description: "Replace the cracked floor tile", amount: { pence: 8500, currency: "GBP" as const }, vatPence: 1700, totalPence: 10200 };
const view = (pilot: Partial<NonNullable<PilotExtraView["pilot"]>> | null = {}): PilotExtraView => ({ version: "customer-variations.v1", jobId: "fictional-job", jobRevision: 5,
  pilot: pilot === null ? null : { jobRevision: 5, jobTitle: "Pilot bathroom", firmName: "Bramble Builders", reference: "Q-0002", vatCharged: true, extra, current: true, agreedAt: null, ...pilot } });
const ok = (body: unknown) => ({ ok: true, json: async () => body });
type Node = React.ReactElement<{ children?: React.ReactNode; onClick?: () => void }>;
function buttons(tree: React.ReactNode): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(buttons);
  if (!React.isValidElement<Node["props"]>(tree)) return [];
  return tree.type === "button" ? [tree] : buttons(tree.props.children);
}
const render = () => { hooks.cursor = 0; return PilotCustomerExtra(); };
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
async function mount() { render(); hooks.effects.splice(0).forEach(effect => effect()); await settle(); return render(); }

it("CW-47 extras: firm first, then the job, the one extra with its price plus VAT, and one button", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ok(view())));
  const html = renderToStaticMarkup(await mount());
  expect(html.indexOf("Bramble Builders")).toBeLessThan(html.indexOf("Pilot bathroom"));
  expect(html).toContain("Replace the cracked floor tile");
  expect(html).toContain("£85.00"); expect(html).toContain("£17.00"); expect(html).toContain("Total including VAT"); expect(html).toContain("£102.00");
  expect(html).not.toMatch(/revision|Synthetic|practice|sign-in|sign in|30eb625d|aaaa|pay/iu);
  expect(buttons(render()).map(button => button.props.children)).toEqual(["I agree to this extra"]);
});

it("CW-47 extras: no VAT anywhere when the accepted quote had none (a builder who isn't VAT-registered)", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ok(view({ vatCharged: false, extra: { ...extra, vatPence: 0, totalPence: 8500 } }))));
  const html = renderToStaticMarkup(await mount());
  expect(html).toContain("Total (no VAT charged)"); expect(html).toContain("£85.00");
  expect(html).not.toMatch(/>VAT<|£17\.00|£102\.00|including VAT/u);
  expect(pilotExtraRows({ netPence: 8500, vatPence: 0, totalPence: 8500 }, false)).toEqual([{ label: "Total (no VAT charged)", value: "£85.00", total: true }]);
  expect(pilotExtraRows({ netPence: 8500, vatPence: 1700, totalPence: 10200 }, true)).toEqual([{ label: "Price", value: "£85.00" }, { label: "VAT", value: "£17.00" }, { label: "Total including VAT", value: "£102.00", total: true }]);
});

it("CW-47 extras: agreeing sends that exact extra revision, hash and price, then shows the date", async () => {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => ok(view()));
  vi.stubGlobal("fetch", fetch);
  buttons(await mount())[0]!.props.onClick!(); await settle();
  const [url, init] = fetch.mock.calls[1]!;
  expect(url).toBe("/api/customer-portal/variation-approvals");
  expect(JSON.parse(init!.body as string)).toEqual({ version: "customer-portal-approval.v1", commandId: "8f0b2a5c-1d3e-4f6a-9b7c-0d1e2f3a4b5c", jobId: "fictional-job",
    expectedJobRevision: 5, target: { kind: "variation", id: extra.id, revision: 2, hash: extra.hash, amount: extra.amount } });
  const html = renderToStaticMarkup(render());
  expect(html).toMatch(/You agreed to this extra on \d+ \w+ \d{4}\./u);
  expect(buttons(render())).toHaveLength(0);
});

it("CW-47 extras: a changed extra, another link's session or a failed read all say the link has expired", async () => {
  for (const body of [view({ current: false }), view(null)]) {
    hooks.cells = []; hooks.effects = [];
    vi.stubGlobal("fetch", vi.fn(async () => ok(body)));
    const html = renderToStaticMarkup(await mount());
    expect(html).toContain(EXPIRED.replace("’", "&#x27;").replace("'", "&#x27;"));
    expect(buttons(render())).toHaveLength(0);
  }
  hooks.cells = []; hooks.effects = [];
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 403 })));
  expect(renderToStaticMarkup(await mount())).toContain(EXPIRED.replace("'", "&#x27;"));
});

it("outside review BA12 P2: a passing fault asks for a reload, never says the link has ended", async () => {
  expect([401, 403, 404, 409].map(pilotExtraReadProblem)).toEqual([EXPIRED, EXPIRED, EXPIRED, EXPIRED]);
  expect([500, 502, 503, null].map(pilotExtraReadProblem)).toEqual([READ_FAILED, READ_FAILED, READ_FAILED, READ_FAILED]);
  for (const fetch of [vi.fn(async () => ({ ok: false, status: 503 })), vi.fn(async () => { throw new TypeError("offline"); })]) {
    hooks.cells = []; hooks.effects = [];
    vi.stubGlobal("fetch", fetch);
    const html = renderToStaticMarkup(await mount());
    expect(html).toContain(READ_FAILED.replace("'", "&#x27;"));
    expect(html).not.toContain("expired");
  }
});

it("outside review BA12-1: an agreement the builder recorded is never shown as the customer's own", async () => {
  const when = () => "29 December 2026";
  expect(pilotExtraAnswered({ agreedAt: "2026-12-29T10:00:00Z", recordedAt: null }, when)).toBe("You agreed to this extra on 29 December 2026.");
  expect(pilotExtraAnswered({ agreedAt: null, recordedAt: "2026-12-29T10:00:00Z" }, when)).toBe("Your builder recorded this extra as agreed on 29 December 2026.");
  expect(pilotExtraAnswered({ agreedAt: null, recordedAt: null }, when)).toBeNull();
  vi.stubGlobal("fetch", vi.fn(async () => ok(view({ recordedAt: "2026-12-29T10:00:00Z" }))));
  const html = renderToStaticMarkup(await mount());
  expect(html).toMatch(/Your builder recorded this extra as agreed on \d+ \w+ \d{4}\./u);
  expect(html).not.toContain("You agreed");
  expect(buttons(render())).toHaveLength(0);
});

it("outside review P1: the page shows the VAT and total stored when the builder sent it, not a fresh sum", () => {
  expect(pilotExtraRows({ netPence: 8500, vatPence: 1699, totalPence: 10199 }, true))
    .toEqual([{ label: "Price", value: "£85.00" }, { label: "VAT", value: "£16.99" }, { label: "Total including VAT", value: "£101.99", total: true }]);
});
