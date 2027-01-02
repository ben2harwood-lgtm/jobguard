import { afterEach, describe, expect, it, vi } from "vitest";
import type { IdentityApplication } from "./identity.application.js";
import { CustomerRefused } from "./customer-signin.js";
import { CustomerFridayApplication, customerFridayHttp } from "./customer-friday.js";

const job = "20000000-0000-4000-8000-000000000002", tenant = "10000000-0000-4000-8000-000000000001", customer = "30000000-0000-4000-8000-000000000003";
const origin = "https://fixture.invalid", token = `${tenant}.${job}.${customer}.${"a".repeat(43)}`;
const headers = { origin, cookie: `jobguard_customer=${token}` };
const read = { version: "customer-friday-read.v1", jobId: job };
const friday = { version: "pilot-customer-friday.v1", jobTitle: "Bathroom", firmName: "Lee & Sons", week: "2026-12-21", sentAt: "2026-12-22T10:00:00Z",
  thisWeek: ["Tiled the splashback"], nextWeek: [] };
function fixture(environment = "pilot_no_charge", result: unknown = friday) {
  const query = vi.fn().mockResolvedValueOnce({ rows: [{ result: { version: "customer-session.v1", jobId: job } }] })
    .mockResolvedValueOnce({ rows: [{ result }] });
  const identity = { allowedOrigin: origin, provider: { digest: (x: string) => `hmac:${x}`, repository: { pool: { query } } } } as unknown as IdentityApplication;
  return { query, app: new CustomerFridayApplication(identity, environment) };
}
afterEach(() => vi.unstubAllEnvs());

describe("CW-47 customer Friday update read", () => {
  it("in the pilot, reads the one update this session's link was sent for, by the same session digest", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    const f = fixture();
    expect(await f.app.run(read, { headers })).toEqual({ friday });
    expect(f.query.mock.calls[0]![0]).toContain("customer_portal_use");
    expect(f.query.mock.calls[1]).toEqual(["SELECT identity.v2_pilot_customer_friday($1,$2,$3,$4) result", [tenant, job, customer, `hmac:customer-session:${token}`]]);
  });
  it("a link that wasn't a Friday link reads null", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    expect(await fixture("pilot_no_charge", null).app.run(read, { headers })).toEqual({ friday: null });
  });
  it.each([["synthetic_demo", "1"], ["production", "1"], ["pilot_no_charge", "0"]])("refuses %s (LOCAL_V2=%s) before any lookup", async (environment, local) => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", local);
    const f = fixture(environment);
    await expect(f.app.run(read, { headers })).rejects.toBeInstanceOf(CustomerRefused);
    expect(f.query).not.toHaveBeenCalled();
  });
  it("refuses other shapes, foreign origins and builder cookies before the update is read", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    for (const [raw, h] of [[{ ...read, tenantId: tenant }, headers], [{ ...read, jobId: "nope" }, headers], [read, { ...headers, origin: "https://foreign.invalid" }],
      [read, { origin, cookie: "jobguard_session=builder" }]] as const) {
      const f = fixture();
      await expect(f.app.run(raw, { headers: h })).rejects.toBeInstanceOf(CustomerRefused);
      expect(f.query.mock.calls.some(call => String(call[0]).includes("v2_pilot_customer_friday"))).toBe(false);
    }
  });
  it("answers a database refusal with the plain customer refusal and no-store", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
    const f = fixture();
    f.query.mockReset().mockResolvedValueOnce({ rows: [{ result: { version: "customer-session.v1", jobId: job } }] })
      .mockRejectedValueOnce(Object.assign(new Error("CUSTOMER_REFUSED"), { code: "42501" }));
    const response = await customerFridayHttp(() => f.app, new Request("https://fixture.invalid/api/customer-portal/friday", { method: "POST", headers, body: JSON.stringify(read) }));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
