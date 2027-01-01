import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

// CW-46 close area: the V2 pilot opens close-out (final account, lock, Final Check read) and data keeping, and each call
// still meets PracticeAccess.job first. Main's pilot (no LOCAL_V2) and production stay closed before any check.
const job = vi.fn(async () => { throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" }); });
vi.mock("../practice-access.js", () => ({ PracticeAccess: class { job = job; session = vi.fn(); } }));
const { V2CloseOutApplication } = await import("./v2-close-out.application.js");
const { DataKeepingApplication } = await import("./data-keeping.application.js");
const { SnagRegisterApplication } = await import("./snag-register.application.js");
const jobId = "10000000-0000-4000-8000-000000000002";
const session = "practice-session.v1.fictional";
const calls = [
  (pool: Pool) => new V2CloseOutApplication(pool, session).read(jobId),
  (pool: Pool) => new V2CloseOutApplication(pool, session).finalCheck(jobId),
  (pool: Pool) => new DataKeepingApplication(pool, session).status(jobId),
  async (pool: Pool) => new SnagRegisterApplication(pool, session).read(jobId),
];

afterEach(() => { vi.unstubAllEnvs(); job.mockClear(); });

describe("CW-46 close area in the V2 pilot", () => {
  it("reaches the firm check in the V2 pilot", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    for (const call of calls) await expect(call({} as Pool)).rejects.toThrow("NOT_FOUND");
    expect(job).toHaveBeenCalledTimes(calls.length);
  });
  it("refuses main's pilot and production before the firm check", async () => {
    for (const [local, env] of [["0", "pilot_no_charge"], ["1", "production"]] as const) {
      vi.stubEnv("JOBGUARD_LOCAL_V2", local); vi.stubEnv("JOBGUARD_ENV", env);
      for (const call of calls) await expect(call({} as Pool)).rejects.toThrow("SYNTHETIC_MODE_REQUIRED");
    }
    expect(job).not.toHaveBeenCalled();
  });
});
