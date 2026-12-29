import { beforeEach, describe, expect, it, vi } from "vitest";
const { read, command, cookie, failure, handoverReleaseFailure, constructed } = vi.hoisted(() => ({ read: vi.fn(), command: vi.fn(), cookie: vi.fn(),
  failure: vi.fn(), handoverReleaseFailure: vi.fn(), constructed: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: cookie }) }));
vi.mock("../../../../../lib/synthetic-server", () => ({ hasSyntheticSession: (value: unknown) => !!value, syntheticPool: () => "pool" }));
vi.mock("@jobguard/api/workspace", () => ({ jobSourceFailure: failure, handoverReleaseFailure,
  HandoverReleaseApplication: class { constructor(...args: unknown[]) { constructed(...args); } read = read; command = command; } }));
import { GET, POST } from "./route";

const params = { params: Promise.resolve({ id: "job" }) };
const post = (body: unknown) => new Request("https://fictional.invalid/", { method: "POST", body: JSON.stringify(body) });
beforeEach(() => {
  for (const mock of [read, command, failure, constructed]) mock.mockReset();
  handoverReleaseFailure.mockReset().mockReturnValue(null); cookie.mockReturnValue({ value: "session" });
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo"); vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
});

describe("V2-G3 handover releases route", () => {
  it("reads and commands with the caller's session, no-store", async () => {
    read.mockResolvedValue({ version: "v2-handover-releases.v1" }); command.mockResolvedValue({ release: { version: 1 }, token: "t" });
    const answer = await GET(new Request("https://fictional.invalid/"), params);
    expect(await answer.json()).toEqual({ version: "v2-handover-releases.v1" });
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(constructed).toHaveBeenCalledWith("pool", "session");
    expect(await (await POST(post({ version: "v2-handover-release-command.v1" }), params)).json()).toEqual({ release: { version: 1 }, token: "t" });
    expect(command).toHaveBeenCalledWith("job", { version: "v2-handover-release-command.v1" });
  });
  it("refuses no session and outside local V2 before constructing anything", async () => {
    cookie.mockReturnValue(undefined); failure.mockReturnValue({ status: 401, body: { code: "UNAUTHENTICATED" } });
    expect((await GET(new Request("https://fictional.invalid/"), params)).status).toBe(401);
    cookie.mockReturnValue({ value: "session" }); failure.mockReturnValue({ status: 403, body: { code: "SYNTHETIC_MODE_REQUIRED" } });
    vi.stubEnv("JOBGUARD_LOCAL_V2", "0");
    expect((await POST(post({}), params)).status).toBe(403);
    expect(constructed).not.toHaveBeenCalled();
  });
  it("maps release refusals first, then the job-source mapping", async () => {
    command.mockRejectedValueOnce(new Error("x"));
    handoverReleaseFailure.mockReturnValueOnce({ status: 409, body: { code: "HANDOVER_SITE_NOT_COMPLETE" } });
    const refused = await POST(post({}), params);
    expect([refused.status, (await refused.json()).code]).toEqual([409, "HANDOVER_SITE_NOT_COMPLETE"]);
    read.mockRejectedValueOnce(new Error("forbidden")); failure.mockReturnValueOnce({ status: 404, body: { code: "NOT_FOUND" } });
    expect((await GET(new Request("https://fictional.invalid/"), params)).status).toBe(404);
  });
  it("HO-SEND: opens in the V2 pilot too, and stays shut in production and outside local V2", async () => {
    read.mockResolvedValue({ ok: true });
    vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    expect((await GET(new Request("https://fictional.invalid/"), params)).status).toBe(200);
    expect(constructed).toHaveBeenCalledTimes(1);
    failure.mockReturnValue({ status: 403, body: { code: "SYNTHETIC_MODE_REQUIRED" } });
    for (const [env, local] of [["production", "1"], ["pilot_no_charge", "0"], ["", "1"]]) {
      vi.stubEnv("JOBGUARD_ENV", env); vi.stubEnv("JOBGUARD_LOCAL_V2", local);
      expect((await GET(new Request("https://fictional.invalid/"), params)).status).toBe(403);
    }
    expect(constructed).toHaveBeenCalledTimes(1);
  });
});
