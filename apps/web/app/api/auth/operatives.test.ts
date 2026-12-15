import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pilotApprovalFixture } from "../../../../../packages/config/src/policy-gates.pilot-test-fixture.js";
import { pilotSessionCookie } from "../../../../../packages/config/src/pilot-resources.js";
import { OperativeAccessError } from "@jobguard/api/identity";
import { POST as operatives } from "./operatives/route";
import { POST as redeem } from "./operative-redeem/route";

const state = vi.hoisted(() => ({
  application: vi.fn(), add: vi.fn(), command: vi.fn(), roster: vi.fn(), redeem: vi.fn(),
  connection: vi.fn(), end: vi.fn(), practice: vi.fn(), resources: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("../../lib/identity-server", async original => ({
  ...await original<typeof import("../../lib/identity-server")>(),
  pilotIdentityApplication: state.application, identityApplication: state.practice,
}));
vi.mock("@jobguard/db", async original => ({
  ...await original<typeof import("@jobguard/db")>(), assertPilotConnection: state.connection,
}));
vi.mock("@jobguard/api/identity", async original => ({
  ...await original<typeof import("@jobguard/api/identity")>(), requirePilotResources: state.resources,
}));

const origin = "https://pilot-auth.invalid", token = "f".repeat(43), csrfToken = "c".repeat(32);
const tenant = "00000000-0000-4000-8000-000000000001";
function http(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`${origin}/api/auth/${path}`, { method: "POST", headers: { origin, ...headers }, body: JSON.stringify(body) });
}
beforeEach(() => {
  for (const [key, value] of Object.entries(pilotApprovalFixture().env)) vi.stubEnv(key, value);
  vi.stubEnv("JOBGUARD_HOSTING", "");
  state.resources.mockReturnValue({ webOrigin: origin, identity: "fictional-target" });
  const operativesApp = { add: state.add, command: state.command, roster: state.roster, redeem: state.redeem };
  state.application.mockReturnValue({
    environment: "pilot_no_charge", provider: { repository: { pool: { end: state.end } } }, requireOperatives: () => operativesApp,
  });
  state.add.mockResolvedValue({ version: "operative-access-result.v1", code: "ABCD EFGH JKMN PQRS TVWX" });
  state.command.mockResolvedValue({ version: "operative-access-result.v1" });
  state.roster.mockResolvedValue({ version: "operative-roster.v1", operatives: [] });
  state.redeem.mockResolvedValue({ sessionToken: token, csrfToken });
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

it("dispatches owner calls by contract version with the pilot session credentials", async () => {
  const headers = { cookie: `${pilotSessionCookie}=${token}`, "x-csrf-token": csrfToken, "x-tenant-id": tenant };
  const add = { version: "operative-add.v1", requested_tenant_id: tenant, displayName: "Sam" };
  const issue = { version: "operative-command.v1", action: "issue_code", requested_tenant_id: tenant, membershipId: tenant };
  const roster = { version: "operative-roster-query.v1", requested_tenant_id: tenant };
  const added = await operatives(http("operatives", add, headers));
  expect(added.headers.get("cache-control")).toBe("no-store");
  expect(await added.json()).toEqual({ version: "operative-access-result.v1", code: "ABCD EFGH JKMN PQRS TVWX" });
  expect(state.add).toHaveBeenCalledWith(add, expect.objectContaining({ sessionToken: token, csrfToken, origin, tenantHeader: tenant }));
  await operatives(http("operatives", issue, headers));
  expect(state.command).toHaveBeenCalledWith(issue, expect.objectContaining({ sessionToken: token }));
  await operatives(http("operatives", roster, headers));
  expect(state.roster).toHaveBeenCalledWith(roster, expect.objectContaining({ sessionToken: token }));
  expect(state.practice).not.toHaveBeenCalled();
});

it("maps owner refusals to stable status codes", async () => {
  const add = { version: "operative-add.v1", requested_tenant_id: tenant, displayName: "Sam" };
  for (const [code, status] of [["OPERATIVE_ADMIN_REFUSED", 403], ["OPERATIVE_SSO_REQUIRED", 409], ["OPERATIVE_REISSUE_LIMIT", 429]] as const) {
    state.add.mockRejectedValueOnce(new OperativeAccessError(code));
    const response = await operatives(http("operatives", add));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ code });
  }
});

it("redeems anonymously, sets only the host-scoped cookie and passes the prior session and its CSRF token for revocation", async () => {
  const body = { version: "operative-redeem.v1", code: "abcd-efgh-jkmn-pqrs-tvwx" };
  const response = await redeem(http("operative-redeem", body, { cookie: `${pilotSessionCookie}=prior`, "x-csrf-token": csrfToken }));
  expect(state.redeem).toHaveBeenCalledWith(body, "web-bootstrap", origin, { sessionToken: "prior", csrfToken });
  expect(await response.json()).toEqual({ version: "operative-signed-in.v1", environment: "pilot_no_charge", csrfToken });
  const cookie = response.headers.get("set-cookie")!;
  for (const value of [`${pilotSessionCookie}=${token}`, "Secure", "HttpOnly", "SameSite=strict"]) expect(cookie).toContain(value);
  expect(response.headers.get("cache-control")).toBe("no-store");
});

it("charges the Cloudflare client address only, refuses other origins and keeps refusals uniform", async () => {
  const body = { version: "operative-redeem.v1", code: "ABCDEFGHJKMNPQRSTVWX" };
  vi.stubEnv("JOBGUARD_HOSTING", "cloudflare");
  await redeem(http("operative-redeem", body, { "cf-connecting-ip": "192.0.2.7", "x-forwarded-for": "198.51.100.1" }));
  expect(state.redeem).toHaveBeenLastCalledWith(body, "192.0.2.7", origin, { sessionToken: undefined, csrfToken: undefined });
  expect(state.end).toHaveBeenCalledTimes(1);
  expect((await redeem(http("operative-redeem", body, { origin: "https://untrusted.invalid" }))).status).toBe(403);
  const { AuthError } = await import("@jobguard/api/identity");
  state.redeem.mockRejectedValueOnce(new AuthError("INVALID_CODE"));
  const refused = await redeem(http("operative-redeem", body));
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({ code: "INVALID_CODE" });
  expect(refused.headers.get("set-cookie")).toBeNull();
});

it("C4b: a synthetic redeem sets the identity and site cookies for 12 hours and clears a left-over practice pairing", async () => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  const site = "00000000-0000-4000-8000-0000000000c4";
  state.practice.mockReturnValue({ environment: "synthetic_demo", requireOperatives: () => ({ redeem: state.redeem }) });
  state.redeem.mockResolvedValue({ sessionToken: token, csrfToken, siteToken: site });
  const response = await redeem(http("operative-redeem", { version: "operative-redeem.v1", code: "ABCDEFGHJKMNPQRSTVWX" }, { cookie: "jg_practice_pair=someone-else" }));
  expect(response.status).toBe(200);
  const cookies = response.headers.getSetCookie();
  expect(response.cookies.get("jg_session")?.value).toBe(site);
  expect(cookies.find(c => c.startsWith("jg_session="))).toContain("Max-Age=43200");
  expect(cookies.find(c => c.startsWith("jobguard_session="))).toContain("Max-Age=43200");
  expect(cookies.find(c => c.startsWith("jg_practice_pair="))).toContain("Max-Age=0");
  expect(await response.json()).not.toHaveProperty("siteToken");
});
