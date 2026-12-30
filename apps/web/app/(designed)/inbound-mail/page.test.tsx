import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

const { pool } = vi.hoisted(() => ({ pool: vi.fn(() => { throw new Error("the database was asked"); }) }));
vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NOT_FOUND_PAGE"); } }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "session" }) }) }));
vi.mock("../../lib/synthetic-server", () => ({ syntheticPool: pool, practiceFailure: () => null }));
import InboundMailPage from "./page";
import { InboundMailTray, TrayOff } from "./tray";
import { GET, POST } from "../../api/v2/inbound-mail/route";

vi.stubGlobal("React", React);
afterEach(() => { vi.unstubAllEnvs(); pool.mockClear(); });
const mode = (local: string, env: string) => { vi.stubEnv("JOBGUARD_LOCAL_V2", local); vi.stubEnv("JOBGUARD_ENV", env); };

it("opens in rehearsal with the tray and in the pilot with the tray off, and nowhere else", () => {
  mode("1", "synthetic_demo");
  expect(InboundMailPage()).toMatchObject({ type: InboundMailTray, props: { pilot: false } });
  mode("1", "pilot_no_charge");
  expect(InboundMailPage()).toMatchObject({ type: InboundMailTray, props: { pilot: true } });
  for (const [local, env] of [["1", "production"], ["", "pilot_no_charge"], ["", "synthetic_demo"]] as const) {
    mode(local, env);
    expect(() => InboundMailPage()).toThrow("NOT_FOUND_PAGE");
  }
});

it("in the pilot it says plainly that forwarding is off, with nothing to press or send", () => {
  const html = renderToStaticMarkup(<TrayOff/>);
  expect(html).toContain("isn’t switched on yet");
  expect(html).toContain("nothing you send is received or read");
  expect(html).not.toMatch(/<button|<form|<input|@/u);
});

it("the pilot's mail route refuses reads and every write before the database is asked", async () => {
  mode("1", "pilot_no_charge");
  vi.stubEnv("AUTH_ALLOWED_ORIGIN", "https://pilot.example.test");
  const read = await GET(new Request("http://localhost/api/v2/inbound-mail"));
  expect([read.status, await read.json()]).toEqual([404, { code: "V2_ONLY" }]);
  for (const action of ["address", "receive", "item"]) {
    const response = await POST(new Request("https://pilot.example.test/api/v2/inbound-mail", { method: "POST",
      headers: { origin: "https://pilot.example.test", "content-type": "application/json" }, body: JSON.stringify({ action, command: {} }) }));
    expect([response.status, await response.json()]).toEqual([404, { code: "V2_ONLY" }]);
  }
  expect(pool).not.toHaveBeenCalled();
});
