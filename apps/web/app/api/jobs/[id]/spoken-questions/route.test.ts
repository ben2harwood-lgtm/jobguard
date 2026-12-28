import { afterEach, beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ spokenOffers: vi.fn(), command: vi.fn(), dismissSpoken: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "session" }) }) }));
vi.mock("../../../../lib/synthetic-server", () => ({ practiceFailure: () => null, syntheticPool: () => ({}) }));
vi.mock("@jobguard/api/workspace", () => ({
  FactReplyApplication: class {},
  OpenFactApplication: class { spokenOffers = state.spokenOffers; command = state.command; dismissSpoken = state.dismissSpoken; },
}));
import { GET, POST } from "./route";

const origin = "http://127.0.0.1:3400";
const context = { params: Promise.resolve({ id: "job" }) };
const post = (body: unknown, from = origin) => POST(new Request(`${origin}/api/jobs/job/spoken-questions`, { method: "POST",
  headers: { "content-type": "application/json", origin: from }, body: JSON.stringify(body) }), context);
const confirm = { version: "v2-open-fact-command.v1", action: "log", source: { kind: "spoken_quote" } };
const dismiss = { version: "v2-spoken-question-command.v1", action: "dismiss" };

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); vi.stubEnv("JOBGUARD_ALLOWED_ORIGINS", origin);
});
afterEach(() => vi.unstubAllEnvs());

it("is not found outside local V2 and refuses another origin", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
  expect((await GET(new Request(origin), context)).status).toBe(404);
  expect((await post(confirm)).status).toBe(404);
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  expect((await post(confirm, "https://elsewhere.invalid")).status).toBe(403);
  expect(state.command).not.toHaveBeenCalled();
});

// CW-46: builder-only offers open in the V2 pilot; production stays closed.
it("opens in the V2 pilot and stays closed in production", async () => {
  vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  state.spokenOffers.mockResolvedValueOnce([]);
  expect((await GET(new Request(origin), context)).status).toBe(200);
  vi.stubEnv("JOBGUARD_ENV", "production_billing");
  expect((await GET(new Request(origin), context)).status).toBe(404);
});

it("takes only a spoken-question confirm or set-aside", async () => {
  state.spokenOffers.mockResolvedValueOnce([]);
  expect(await (await GET(new Request(origin), context)).json()).toEqual({ version: "v2-spoken-questions.v1", offers: [] });
  for (const body of [{ ...confirm, source: undefined }, { ...confirm, action: "answer" }, { version: "v2-fact-reply-command.v1" }, [], null]) {
    const refused = await post(body);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ code: "OPEN_FACT_INVALID_COMMAND" });
  }
  expect(state.command).not.toHaveBeenCalled();
  state.command.mockResolvedValueOnce({ factId: "fact" });
  expect(await (await post(confirm)).json()).toEqual({ factId: "fact" });
  expect(state.command).toHaveBeenCalledWith("job", confirm);
  state.dismissSpoken.mockResolvedValueOnce({ commandId: "c" });
  expect(await (await post(dismiss)).json()).toEqual({ commandId: "c" });
  expect(state.dismissSpoken).toHaveBeenCalledWith("job", dismiss);
});

it("returns typed conflicts and hides database detail", async () => {
  state.command.mockRejectedValueOnce(new Error("OPEN_FACT_OFFER_CLOSED"));
  const closed = await post(confirm);
  expect(closed.status).toBe(409);
  expect(await closed.json()).toEqual({ code: "OPEN_FACT_OFFER_CLOSED" });
  state.spokenOffers.mockRejectedValueOnce(new Error("private database diagnostics"));
  const failed = await GET(new Request(origin), context);
  expect(failed.status).toBe(503);
  expect(failed.headers.get("cache-control")).toBe("no-store");
  expect(await failed.json()).toEqual({ code: "DATABASE_UNAVAILABLE" });
});
