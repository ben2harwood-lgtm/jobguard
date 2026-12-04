import { beforeEach, expect, it, vi } from "vitest";
const stub = vi.hoisted(() => ({ auth: vi.fn(), pair: vi.fn(), list: vi.fn(), pool: {}, cookie: "fictional-session" as string | undefined }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => stub.cookie ? { value: stub.cookie } : undefined }) }));
vi.mock("@jobguard/db", () => ({ authenticatePracticeSession: stub.auth, PracticeSentRepository: class { list = stub.list; } }));
vi.mock("../../lib/linked-practice-entry", () => ({ enforcePracticePair: stub.pair }));
vi.mock("../../lib/synthetic-server", () => ({ syntheticPool: () => stub.pool, practiceFailure: () => null }));
import { GET as route } from "./route";
import { pageSessionBinding } from "../../lib/page-session";

const bound = (session = "fictional-session", headers: Record<string, string> = { "x-jobguard-page-session": pageSessionBinding(session) }) => new Request("https://practice.invalid/api/practice-sent", { headers });
const GET = (request: Request = bound()) => route(request);

const context = { tenantId: "fictional-firm" };
beforeEach(() => { vi.clearAllMocks(); stub.cookie = "fictional-session"; stub.auth.mockResolvedValue({ context, digest: "f".repeat(64) }); stub.list.mockResolvedValue([]); stub.pair.mockResolvedValue(true); });

it("lists only the server-resolved firm's sends and prevents caching", async () => {
  stub.list.mockResolvedValue([{ kind: "quote", sendId: "s1", practice: true }]);
  const response = await GET();
  expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toEqual({ items: [{ kind: "quote", sendId: "s1", practice: true }] });
  expect(stub.pair).toHaveBeenCalledWith(stub.pool, "fictional-session");
  expect(stub.auth).toHaveBeenCalledWith(stub.pool, "fictional-session"); expect(stub.list).toHaveBeenCalledWith(context, "f".repeat(64));
});

it("refuses without a practice session and reads nothing", async () => {
  stub.cookie = undefined; stub.auth.mockRejectedValue(new Error("UNAUTHENTICATED"));
  expect((await GET()).status).toBe(401); expect(stub.list).not.toHaveBeenCalled();
});

it("V2-PAIR-1: refuses a linked session without its exact browser pairing before reading", async () => {
  stub.pair.mockRejectedValue(Object.assign(new Error("UNAUTHENTICATED"), { code: "UNAUTHENTICATED" }));
  expect((await GET()).status).toBe(401); expect(stub.auth).not.toHaveBeenCalled(); expect(stub.list).not.toHaveBeenCalled();
});

it("refuses a page bound to another session (an account switch in another tab) before reading", async () => {
  for (const request of [bound("another-session"), bound("fictional-session", {})]) {
    const response = await GET(request);
    expect(response.status).toBe(409); expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ code: "SESSION_CHANGED" });
  }
  expect(stub.list).not.toHaveBeenCalled();
});

it("has no write export", async () => {
  const route = await import("./route.js");
  expect(Object.keys(route).sort()).toEqual(["GET"]);
});
