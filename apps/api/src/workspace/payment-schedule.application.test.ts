import { afterEach, expect, it, vi } from "vitest";
import { PaymentScheduleApplication } from "./payment-schedule.application.js";
import type { Pool } from "pg";
const pool = { query: vi.fn(() => { throw new Error("database must not be reached"); }) } as unknown as Pool;
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
it.each([undefined, "0"])("V2 schedule is unavailable without the exact flag (%s)", async flag => {
  if (flag) vi.stubEnv("JOBGUARD_LOCAL_V2", flag); else vi.stubEnv("JOBGUARD_LOCAL_V2", undefined);
  vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  const app = new PaymentScheduleApplication(pool);
  await expect(app.read("irrelevant")).rejects.toMatchObject({code:"SYNTHETIC_MODE_REQUIRED"});
  await expect(app.set("irrelevant", {})).rejects.toMatchObject({code:"SYNTHETIC_MODE_REQUIRED"});
  expect(pool.query).not.toHaveBeenCalled();
});
it("V2 flag cannot enable the schedule in production_billing", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "production_billing");
  await expect(new PaymentScheduleApplication(pool).set("irrelevant", {})).rejects.toMatchObject({code:"SYNTHETIC_MODE_REQUIRED"});
  expect(pool.query).not.toHaveBeenCalled();
});
// CW-46: the V2 pilot opens the schedule, but only on a pilot-marked database (the practice session check asks it).
it("V2 pilot: an unmarked database refuses before any session or schedule is read", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
  const query = vi.fn(async (sql: string) => ({ rows: sql.includes("v2_is_pilot") ? [{ pilot: false }] : [] }));
  const unmarked = { query } as unknown as Pool;
  await expect(new PaymentScheduleApplication(unmarked, "33333333-3333-4333-8333-333333333333").read("irrelevant"))
    .rejects.toMatchObject({code:"SYNTHETIC_MODE_REQUIRED"});
  expect(query.mock.calls.map(([sql]) => sql)).toEqual(["SELECT app.v2_is_pilot() AS pilot"]);
});
it("requires an authenticated session before reading or writing", async () => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  const app = new PaymentScheduleApplication(pool);
  await expect(app.read("irrelevant")).rejects.toMatchObject({code:"UNAUTHENTICATED"});
  await expect(app.set("irrelevant", {})).rejects.toMatchObject({code:"UNAUTHENTICATED"});
  expect(pool.query).not.toHaveBeenCalled();
});
it.each(["v2-stage-draft-command.v1", "v2-stage-draft-withdraw-command.v1"])("K5B-1 %s keeps the schedule's gates", async version => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", undefined); vi.stubEnv("JOBGUARD_ENV", "synthetic_demo");
  await expect(new PaymentScheduleApplication(pool, "session").set("irrelevant", { version })).rejects.toMatchObject({code:"SYNTHETIC_MODE_REQUIRED"});
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1");
  await expect(new PaymentScheduleApplication(pool).set("irrelevant", { version })).rejects.toMatchObject({code:"UNAUTHENTICATED"});
  expect(pool.query).not.toHaveBeenCalled();
});
