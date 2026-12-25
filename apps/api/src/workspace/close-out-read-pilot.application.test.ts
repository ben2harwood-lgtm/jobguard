import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

// CW-46 run area: a pilot job page reads its saved progress (the final account and its lock), so that one read answers
// in the V2 pilot after PracticeAccess.job. Every close-out command and the Final Check read stay rehearsal-only here.
const job = vi.fn(async () => { throw Object.assign(new Error("NOT_FOUND"), { code: "NOT_FOUND" }); });
vi.mock("../practice-access.js", () => ({ PracticeAccess: class { job = job; session = vi.fn(); } }));
const { V2CloseOutApplication } = await import("./v2-close-out.application.js");
const jobId = "10000000-0000-4000-8000-000000000002";
const session = "practice-session.v1.fictional";
const app = () => new V2CloseOutApplication({} as Pool, session);
const assemble = { version: "final-account.assemble.v1", commandId: "10000000-0000-4000-8000-000000000003", expectedRevision: 0 };

afterEach(() => { vi.unstubAllEnvs(); job.mockClear(); });

describe("CW-46 run area: saved-progress read in the V2 pilot", () => {
  it("reaches the firm check for the read in the V2 pilot and in the rehearsal", async () => {
    for (const env of ["pilot_no_charge", "synthetic_demo"]) {
      vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", env);
      await expect(app().read(jobId)).rejects.toThrow("NOT_FOUND");
    }
    expect(job).toHaveBeenCalledTimes(2);
  });
  // CW-46 close area: the close-out commands and the Final Check read now open in the V2 pilot too, firm check first.
  it("takes close-out commands and the Final Check read to the firm check in the V2 pilot", async () => {
    vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); vi.stubEnv("JOBGUARD_ENV", "pilot_no_charge");
    await expect(app().command(jobId, assemble)).rejects.toThrow("NOT_FOUND");
    await expect(app().finalCheck(jobId)).rejects.toThrow("NOT_FOUND");
    expect(job).toHaveBeenCalledTimes(2);
  });
  it("refuses the read in main's pilot and production before the firm check", async () => {
    for (const [local, env] of [["0", "pilot_no_charge"], ["1", "production"]] as const) {
      vi.stubEnv("JOBGUARD_LOCAL_V2", local); vi.stubEnv("JOBGUARD_ENV", env);
      await expect(app().read(jobId)).rejects.toThrow("SYNTHETIC_MODE_REQUIRED");
    }
    expect(job).not.toHaveBeenCalled();
  });
});
