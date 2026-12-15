import { afterEach, beforeEach, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ verify: vi.fn(), signout: vi.fn(), credentials: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../../../lib/identity-server", () => ({ identityApplication: () => ({ verify: f.verify, signout: f.signout }), identityCredentials: f.credentials }));
import { POST } from "./route";
const origin = "https://practice.invalid";
const request = (headers: Record<string, string> = {}) => new Request(`${origin}/api/auth/verify`, { method: "POST", headers: { origin, ...headers }, body: JSON.stringify({ version: "identity-verify.v1" }) });
beforeEach(() => {
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  f.verify.mockResolvedValue({ sessionToken: "new-identity", csrfToken: "new-csrf" });
  f.signout.mockResolvedValue({ version: "identity-signed-out.v1" });
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetAllMocks(); });

it("C4b: an email sign-in on a shared phone drops the previous site session cookies and ends the prior session given its CSRF token", async () => {
  const prior = { sessionToken: "operative-identity", csrfToken: "operative-csrf", origin };
  f.credentials.mockResolvedValue(prior);
  const response = await POST(request({ "x-csrf-token": "operative-csrf" }));
  expect(response.status).toBe(200);
  expect(f.signout).toHaveBeenCalledWith(prior);
  const cookies = response.headers.getSetCookie();
  expect(response.cookies.get("jobguard_session")?.value).toBe("new-identity");
  for (const name of ["jg_session", "jg_practice_pair"]) expect(cookies.find(c => c.startsWith(`${name}=`))).toContain("Max-Age=0");
});

it("C4b: without the prior CSRF token the prior session is not touched, but the site cookies are still dropped", async () => {
  f.credentials.mockResolvedValue({ sessionToken: "operative-identity", csrfToken: undefined, origin });
  const response = await POST(request());
  expect(response.status).toBe(200);
  expect(f.signout).not.toHaveBeenCalled();
  for (const name of ["jg_session", "jg_practice_pair"]) expect(response.headers.getSetCookie().find(c => c.startsWith(`${name}=`))).toContain("Max-Age=0");
});

it("C4b: a failed verify changes no cookie and revokes nothing", async () => {
  f.credentials.mockResolvedValue({ sessionToken: "operative-identity", csrfToken: "operative-csrf", origin });
  f.verify.mockRejectedValue(new Error("storage"));
  const response = await POST(request({ "x-csrf-token": "operative-csrf" }));
  expect(response.status).not.toBe(200);
  expect(f.signout).not.toHaveBeenCalled();
  expect(response.headers.get("set-cookie")).toBeNull();
});
