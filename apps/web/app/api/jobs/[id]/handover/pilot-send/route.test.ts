import { afterEach, expect, it, vi } from "vitest";
const built = vi.hoisted(() => ({ count: 0, sent: [] as [string, unknown][] }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "session" }) }) }));
vi.mock("@jobguard/api/workspace", () => ({
  PilotHandoverSendApplication: class { constructor() { built.count += 1; }
    async view() { return { version: "pilot-handover-send-view.v1" }; }
    async send(jobId: string, body: unknown) { built.sent.push([jobId, body]); return { version: "pilot-handover-sent.v1", outcome: "sent" }; } },
  pilotHandoverSendFailure: () => ({ status: 503, code: "PILOT_SEND_FAILED" }),
}));
vi.mock("../../../../../lib/identity-server", () => ({ identityApplication: () => ({ allowedOrigin: "https://pilot.example.test", provider: { digest: (v: string) => v } }) }));
vi.mock("../../../../../lib/linked-practice-entry", () => ({ enforcePracticePair: async () => undefined }));
vi.mock("../../../../../lib/synthetic-server", () => ({ syntheticPool: () => ({}) }));
import { GET, POST } from "./route";
afterEach(() => { vi.unstubAllEnvs(); built.count = 0; built.sent = []; });
const params = { params: Promise.resolve({ id: "5cc8d134-3b1f-41be-91f2-0f5b2a70cb6d" }) };
const request = (method: string, origin = "https://pilot.example.test") => new Request("https://pilot.example.test/api/jobs/x/handover/pilot-send",
  { method, headers: { origin, "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify({ version: "pilot-handover-send.v1" }) } : {}) });

it("HO-SEND: the pilot send route is closed in rehearsal, production and anything else, before any work", async () => {
  for (const [local, env] of [["1", "synthetic_demo"], ["1", "production"], [undefined, "pilot_no_charge"], ["1", undefined]] as const) {
    vi.stubEnv("JOBGUARD_LOCAL_V2", local); vi.stubEnv("JOBGUARD_ENV", env);
    for (const response of [await GET(request("GET"), params), await POST(request("POST"), params)]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: "PILOT_SEND_UNAVAILABLE" });
    }
  }
  expect(built.count).toBe(0);
});

it("HO-SEND: a send from another site is refused before anything is built", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  expect((await POST(request("POST", "https://evil.example.test"), params)).status).not.toBe(200);
  expect(built.count).toBe(0);
});

it("HO-SEND: in the pilot the read and the send reach the application, no-store, with the body as sent", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  const read = await GET(request("GET"), params);
  expect([read.status, read.headers.get("cache-control")]).toEqual([200, "no-store"]);
  expect((await POST(request("POST"), params)).status).toBe(200);
  expect(built.sent).toEqual([["5cc8d134-3b1f-41be-91f2-0f5b2a70cb6d", { version: "pilot-handover-send.v1" }]]);
});
