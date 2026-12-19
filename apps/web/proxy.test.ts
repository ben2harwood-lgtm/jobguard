import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
const gate = vi.hoisted(() => vi.fn());
const gateKey = Symbol.for("jobguard.v2.practiceGate");
import { config, proxy } from "./proxy";

const portalActions = ["issue", "revoke", "signin", "signout", "read", "messages", "quote", "quote-accept", "stages", "stage-acknowledge", "variations/read", "variation-approvals", "extra-approvals", "practice-pay-now"];
const request = (path: string, cookie?: string, method = "GET") => new NextRequest(`https://jobguard.example.invalid${path}`, {
  method,
  headers: cookie === undefined ? {} : { cookie },
});

describe("Next 16 proxy retains the customer-cookie API boundary", () => {
  it.each(["/api/jobs", "/api/auth/session", "/api/session", "/api/customer-portal/read", "/api/customer-portal/variations/read"])("matches %s", path => {
    // The Next 16 testing helper retains its middleware name.
    expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: path })).toBe(true);
  });

  it.each(["/", "/jobs", "/customer-portal", "/apiary", "/_next/static/chunk.js"])("does not intercept %s", path => {
    expect(unstable_doesMiddlewareMatch({ config, nextConfig: {}, url: path })).toBe(false);
  });

  it.each(portalActions)("preserves the exact portal exception %s", async action => {
    const response = await proxy(request(`/api/customer-portal/${action}`, "jobguard_customer=fictional"));
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.has("set-cookie")).toBe(false);
  });

  it.each([
    "/api/jobs", "/api/auth/session", "/api/session", "/api/pay-now-attempts",
    "/api/contractor/site/jobs", "/api/customer-portal",
    "/api/customer-portal/practice-pay-now/", "/api/customer-portal/practice-pay-now/extra",
    "/api/customer-portal/read/", "/api/customer-portal/read/extra",
    "/api/customer-portal/extra-approvals/", "/api/customer-portal/extra-approvals/extra",
    "/api/customer-portal/EXTRA-APPROVALS", "/api/customer-portal/unknown", "/api/customer-portal/READ",
    "/api/customer-portal/variations", "/api/customer-portal/variation-approvals/extra",
    // V2-G3: only the exact handover receipt path is exempt.
    "/api/v2/handover/", "/api/v2/handover/extra", "/api/v2/HANDOVER", "/api/v2", "/api/jobs/fictional/handover/releases",
    // QW-4: builder snag routes are never customer routes.
    "/api/jobs/fictional/snags", "/api/jobs/fictional/snags/fictional/events", "/api/jobs/fictional/snags/fictional/photos",
  ])("denies customer access to %s even alongside builder cookies", async path => {
    for (const cookie of ["jobguard_customer=fictional", "jobguard_customer=", "jobguard_customer=fictional; jg_session=legacy; jobguard_session=builder"]) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
        const response = await proxy(request(path, cookie, method));
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ code: "UNAUTHENTICATED" });
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.has("x-middleware-next")).toBe(false);
        expect(response.headers.has("set-cookie")).toBe(false);
      }
    }
  });

  it("lets a portal cookie holder reach the token-authorized handover receipt", async () => {
    // The route still checks its origin and the link token; the portal cookie grants nothing there.
    const response = await proxy(request("/api/v2/handover", "jobguard_customer=fictional", "POST"));
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.has("set-cookie")).toBe(false);
  });

  it.each([undefined, "jg_session=legacy", "jobguard_session=builder"])("leaves builder authentication to the route for %s", async cookie => {
    expect((await proxy(request("/api/jobs", cookie))).headers.get("x-middleware-next")).toBe("1");
  });
});

describe("V2-E2: the reply link's token-only write", () => {
  afterEach(() => { vi.unstubAllEnvs(); delete (globalThis as Record<symbol, unknown>)[gateKey]; });
  it("passes a POST to /api/v2/replies with a customer or builder cookie through to the route", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    (globalThis as Record<symbol, unknown>)[gateKey] = gate;
    gate.mockReset(); gate.mockResolvedValue("UNAUTHENTICATED");
    for (const cookie of ["jobguard_customer=fictional", "jg_session=11111111-1111-4111-8111-111111111111",
      "jobguard_customer=fictional; jg_session=11111111-1111-4111-8111-111111111111"]) {
      expect((await proxy(request("/api/v2/replies", cookie, "POST"))).headers.get("x-middleware-next")).toBe("1");
    }
    expect(gate).not.toHaveBeenCalled();
  });
  it.each(["GET", "PUT", "DELETE"])("still denies a customer cookie on %s and on near paths", async method => {
    expect((await proxy(request("/api/v2/replies", "jobguard_customer=fictional", method))).status).toBe(401);
    for (const path of ["/api/v2/replies/", "/api/v2/replies/x", "/api/v2/REPLIES"]) {
      expect((await proxy(request(path, "jobguard_customer=fictional", "POST"))).status).toBe(401);
    }
  });
});

describe("V2-PAIR-1: the local V2 practice gate", () => {
  const practice = "jg_session=11111111-1111-4111-8111-111111111111";
  const at = (path: string, method: string, headers: Record<string, string>) => new NextRequest(`http://127.0.0.1:3400${path}`, { method, headers });
  beforeEach(() => { gate.mockReset(); gate.mockResolvedValue(null); vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("AUTH_ALLOWED_ORIGIN", "https://v2.jobguard.invalid"); });
  beforeEach(() => { (globalThis as Record<symbol, unknown>)[gateKey] = gate; });
  afterEach(() => { vi.unstubAllEnvs(); delete (globalThis as Record<symbol, unknown>)[gateKey]; });

  it("HO-02: a stale practice cookie cannot block a token-only handover acknowledgement", async () => {
    gate.mockResolvedValue("UNAUTHENTICATED");
    for (const cookie of [practice, `jobguard_customer=fictional; ${practice}`]) {
      const response = await proxy(at("/api/v2/handover", "POST", { cookie, origin: "https://v2.jobguard.invalid" }));
      expect(response.status).toBe(200);
      expect(response.headers.get("x-middleware-next")).toBe("1");
      expect(response.headers.has("set-cookie")).toBe(false);
    }
    expect(gate).not.toHaveBeenCalled();
  });

  it("HO-02: still checks practice cookies on other methods, near paths and builder releases", async () => {
    gate.mockResolvedValue("UNAUTHENTICATED");
    const headers = { cookie: practice, origin: "https://v2.jobguard.invalid" };
    for (const method of ["GET", "PUT", "DELETE"]) {
      expect((await proxy(at("/api/v2/handover", method, headers))).status).toBe(401);
      expect((await proxy(request("/api/v2/handover", "jobguard_customer=fictional", method))).status).toBe(401);
    }
    for (const path of ["/api/v2/handover/", "/api/v2/handover/x", "/api/v2/HANDOVER", "/api/jobs/x/handover/releases"]) {
      expect((await proxy(at(path, "POST", headers))).status).toBe(401);
    }
  });

  it("refuses every practice request when the launcher did not preload the gate", async () => {
    delete (globalThis as Record<symbol, unknown>)[gateKey];
    for (const request of [at("/api/jobs/x/supplier-lines", "GET", { cookie: practice }),
      at("/api/v2-backend/jobs/x/quotes", "POST", { cookie: practice, origin: "https://v2.jobguard.invalid" })]) {
      const response = await proxy(request);
      expect(response.status).toBe(503); expect(await response.json()).toEqual({ code: "PRACTICE_GATE_UNAVAILABLE" });
    }
  });

  it("refuses a practice save from a missing or foreign origin before any route, and never asks the gate", async () => {
    vi.stubEnv("NODE_ENV", "development");
    for (const headers of [{ cookie: practice }, { cookie: practice, origin: "https://attacker.invalid" }, { cookie: practice, origin: "null" },
      { cookie: practice, origin: "http://localhost:3400" }, { cookie: practice, origin: "http://127.0.0.1:3400" }]) {
      const response = await proxy(at("/api/jobs/x/discard", "POST", headers));
      expect(response.status).toBe(403); expect(await response.json()).toEqual({ code: "ORIGIN_FORBIDDEN" });
    }
    // With no configured origin, every save is refused.
    vi.stubEnv("AUTH_ALLOWED_ORIGIN", "");
    expect((await proxy(at("/api/jobs/x/discard", "POST", { cookie: practice, origin: "https://v2.jobguard.invalid" }))).status).toBe(403);
    expect(gate).not.toHaveBeenCalled();
  });

  it("asks the gate on reads and configured-origin saves, and refuses with 401 when it does", async () => {
    gate.mockResolvedValueOnce("UNAUTHENTICATED");
    const read = await proxy(at("/api/jobs/x/supplier-lines", "GET", { cookie: practice }));
    expect(read.status).toBe(401); expect(gate).toHaveBeenCalledWith(practice, process.env);
    const save = await proxy(at("/api/v2-backend/jobs/x/quotes", "POST", { cookie: practice, origin: "https://v2.jobguard.invalid" }));
    expect(save.headers.get("x-middleware-next")).toBe("1");
  });

  it("leaves sign-in, requests with no practice cookie and other builds alone", async () => {
    expect((await proxy(at("/api/auth/practice", "POST", { cookie: practice }))).headers.get("x-middleware-next")).toBe("1");
    expect((await proxy(at("/api/jobs", "POST", {}))).headers.get("x-middleware-next")).toBe("1");
    vi.stubEnv("JOBGUARD_LOCAL_V2", "");
    expect((await proxy(at("/api/jobs/x/discard", "POST", { cookie: practice }))).headers.get("x-middleware-next")).toBe("1");
    expect(gate).not.toHaveBeenCalled();
  });
});
