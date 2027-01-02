import { afterEach, beforeEach, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ deleteAccount: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("../../../lib/identity-server", () => ({ identityApplication: () => ({ deleteAccount: f.deleteAccount }),
  identityCredentials: async () => ({ sessionToken: "identity", csrfToken: "csrf", origin: "https://practice.invalid" }) }));
import { POST } from "./route";
const body = { version: "identity-delete-account.v1", email: "anna@first.example", confirm: "DELETE" };
const call = () => POST(new Request("https://practice.invalid/api/auth/delete-account", { method: "POST", body: JSON.stringify(body) }));
beforeEach(() => { vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); f.deleteAccount.mockReset(); f.deleteAccount.mockResolvedValue({ version: "identity-account-deleted.v1", receipt: "r" }); });
afterEach(() => vi.unstubAllEnvs());

it("clears all three cookies once the account is deleted", async () => {
  const response = await call();
  expect(response.status).toBe(200);
  expect(f.deleteAccount).toHaveBeenCalledWith(body, { sessionToken: "identity", csrfToken: "csrf", origin: "https://practice.invalid" });
  for (const name of ["jobguard_session", "jg_session", "jg_practice_pair"])
    expect(response.headers.getSetCookie().find(cookie => cookie.startsWith(`${name}=`))).toContain("Max-Age=0");
});
it("keeps the cookies when nothing was deleted", async () => {
  f.deleteAccount.mockRejectedValue(new Error("storage"));
  const response = await call();
  expect(response.status).toBe(503);
  expect(response.headers.get("set-cookie")).toBeNull();
});
it("is not there outside Complete Works Commercial", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "");
  expect((await call()).status).toBe(404);
  expect(f.deleteAccount).not.toHaveBeenCalled();
});
