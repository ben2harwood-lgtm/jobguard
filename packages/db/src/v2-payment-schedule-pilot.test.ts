// CW-46: the V2 payment schedule opens in the pilot only on a pilot-marked database; production never.
import type { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { PaymentScheduleRepository } from "./v2-payment-schedule-repository.js";

const context = { tenantId: "11111111-1111-4111-8111-111111111111" } as never;
afterEach(() => vi.unstubAllEnvs());

it.each([
  ["pilot_no_charge", false, "SELECT app.v2_is_pilot() AS pilot"],
  ["production_billing", true, null],
])("%s (marker %s) refuses before any schedule is read", async (mode, pilot, onlyQuery) => {
  vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", mode);
  const query = vi.fn(async (_sql: string) => ({ rows: [{ pilot }] }));
  const repo = new PaymentScheduleRepository({ query, connect: vi.fn() } as unknown as Pool);
  await expect(repo.read(context, "job")).rejects.toMatchObject({ code: "SYNTHETIC_MODE_REQUIRED" });
  expect(query.mock.calls.map(([sql]) => sql)).toEqual(onlyQuery ? [onlyQuery] : []);
});
