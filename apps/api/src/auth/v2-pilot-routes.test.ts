import { ForbiddenException, UnauthorizedException, type ExecutionContext } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApplicationAuthGuard } from "./application-auth.guard.js";
import type { IdentityApplication } from "./identity.application.js";
import { V2_PILOT_ROUTES, v2PilotMode, v2PilotRouteAllowed, type V2PilotRoute } from "./v2-pilot-routes.js";

const RAMS = { method: "GET", path: /^\/jobs\/[0-9a-f-]{36}\/rams$/u } as const satisfies V2PilotRoute;
const JOB = "/jobs/00000000-0000-4000-8000-000000000001/rams";
function execution(request: Record<string, unknown>) {
  return { switchToHttp: () => ({ getRequest: () => ({ headers: {}, ...request }) }) } as unknown as ExecutionContext;
}
function guard(context: () => Promise<unknown>) {
  return new ApplicationAuthGuard(() => ({ context: vi.fn(context) }) as unknown as IdentityApplication);
}
function pilot() { vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge"); }
afterEach(() => { vi.unstubAllEnvs(); (V2_PILOT_ROUTES as V2PilotRoute[]).length = 0; });

describe("P4 pilot routes", () => {
  it("names pilot only with the local V2 switch and pilot_no_charge", () => {
    expect(v2PilotMode({ JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" })).toBe(true);
    for (const env of [{ JOBGUARD_ENV: "pilot_no_charge" }, { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" },
      { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "production" }, { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot" }]) {
      expect(v2PilotMode(env)).toBe(false);
    }
  });

  it("matches method and the whole path", () => {
    expect(v2PilotRouteAllowed("GET", JOB, [RAMS])).toBe(true);
    expect(v2PilotRouteAllowed("POST", JOB, [RAMS])).toBe(false);
    expect(v2PilotRouteAllowed(undefined, JOB, [RAMS])).toBe(false);
    expect(v2PilotRouteAllowed("GET", `${JOB}/extra`, [RAMS])).toBe(false);
    expect(v2PilotRouteAllowed("GET", JOB)).toBe(false);
  });

  it("starts with no pilot routes", () => {
    expect(V2_PILOT_ROUTES).toEqual([]);
  });

  it("admits a verified real session in pilot only on a listed route", async () => {
    pilot();
    const verified = guard(async () => ({}));
    await expect(verified.canActivate(execution({ method: "GET", path: JOB }))).rejects.toMatchObject({ response: { code: "SYNTHETIC_WORKFLOW_ONLY" } });
    (V2_PILOT_ROUTES as V2PilotRoute[]).push(RAMS);
    await expect(verified.canActivate(execution({ method: "GET", path: JOB }))).resolves.toBe(true);
    await expect(verified.canActivate(execution({ method: "POST", path: JOB }))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("never admits an unverified session or a practice cookie in pilot", async () => {
    pilot();
    (V2_PILOT_ROUTES as V2PilotRoute[]).push(RAMS);
    const refused = guard(async () => { throw Object.assign(new Error("UNAUTHENTICATED"), { code: "UNAUTHENTICATED" }); });
    await expect(refused.canActivate(execution({ method: "GET", path: JOB }))).rejects.toBeInstanceOf(UnauthorizedException);
    const practice = execution({ method: "GET", path: JOB, headers: { cookie: "jg_session=00000000-0000-4000-8000-000000000002" } });
    await expect(refused.canActivate(practice)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("keeps listed routes closed to real sessions outside pilot", async () => {
    (V2_PILOT_ROUTES as V2PilotRoute[]).push(RAMS);
    for (const env of ["synthetic_demo", "production"]) {
      vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", env);
      await expect(guard(async () => ({})).canActivate(execution({ method: "GET", path: JOB }))).rejects.toMatchObject({ response: { code: "SYNTHETIC_WORKFLOW_ONLY" } });
    }
  });
});
