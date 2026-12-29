import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PilotCustomerFriday, { FRIDAY_READ_FAILED, pilotFridayReadProblem } from "./pilot-friday";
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
beforeEach(() => { hooks.cursor = 0; hooks.cells = []; hooks.effects = []; vi.stubGlobal("React", React); vi.stubGlobal("window", { location: { search: "?job=job-1" } }); });
afterEach(() => vi.unstubAllGlobals());
const render = () => { hooks.cursor = 0; return renderToStaticMarkup(<>{PilotCustomerFriday()}</>); };
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
async function mount(response: { ok: boolean; status?: number; json?: () => Promise<unknown> } | Error) {
  vi.stubGlobal("fetch", vi.fn(async () => { if (response instanceof Error) throw response; return response; }));
  render(); hooks.effects.splice(0).forEach(effect => effect()); await settle(); return render();
}
const friday = { version: "pilot-customer-friday.v1", jobTitle: "Pilot bathroom", firmName: "Bramble Pilot Builders", week: "2026-12-21",
  sentAt: "2026-12-22T10:00:00Z", thisWeek: ["Tiled the splashback"], nextWeek: [] };

it("CW-47 Friday: shows the firm, the job, the week and the two lists, read only", async () => {
  const html = await mount({ ok: true, json: async () => ({ friday }) });
  expect(JSON.parse((vi.mocked(fetch).mock.calls[0]![1] as RequestInit).body as string)).toEqual({ version: "customer-friday-read.v1", jobId: "job-1" });
  expect(html).toContain("Bramble Pilot Builders");
  expect(html).toContain("Pilot bathroom");
  expect(html).toContain("Update for the week of 21 December 2026, sent 22 December 2026");
  expect(html).toContain("Tiled the splashback");
  expect(html).toContain("Nothing planned for next week yet.");
  expect(html).not.toMatch(/<button|£|practice|sandbox|sign in|synthetic/iu);
});

it("a refused, withdrawn or non-Friday link says ask for a new one", async () => {
  expect(await mount({ ok: false, status: 403 })).toContain(EXPIRED);
  hooks.cells = []; hooks.effects = [];
  expect(await mount({ ok: true, json: async () => ({ friday: null }) })).toContain(EXPIRED);
});

it("outside review BA13-5: an outage or a dropped connection asks for a reload, never says the link has ended", async () => {
  expect([401, 403, 404, 409].map(pilotFridayReadProblem)).toEqual([EXPIRED, EXPIRED, EXPIRED, EXPIRED]);
  expect([500, 503, null].map(pilotFridayReadProblem)).toEqual([FRIDAY_READ_FAILED, FRIDAY_READ_FAILED, FRIDAY_READ_FAILED]);
  for (const response of [{ ok: false, status: 503 }, new TypeError("offline"), { ok: true, json: async () => { throw new SyntaxError("bad"); } }]) {
    hooks.cells = []; hooks.effects = [];
    const html = await mount(response);
    expect(html).toContain(FRIDAY_READ_FAILED.replace("'", "&#x27;"));
    expect(html).not.toContain("expired");
  }
});
