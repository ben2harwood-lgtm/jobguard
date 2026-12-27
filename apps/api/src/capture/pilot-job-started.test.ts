import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// FM-M1 delta review P2: the guided practice job (CW-22) must not count as a pilot job start, or the builder's first
// real job would show as their second and the time-to-first-job figure would start from the practice job.
const recordPilotEvent = vi.fn(async () => undefined);
const practiceList = vi.fn(async () => [] as string[]);
vi.mock("@jobguard/db", async importOriginal => ({
  ...(await importOriginal<typeof import("@jobguard/db")>()),
  recordPilotEvent,
  PracticeJobRepository: class { list = practiceList; },
}));
const { DEMO_TENANT_ID } = await import("@jobguard/db");
const { CaptureApplication } = await import("./capture.application.js");

function app(replay: { job_id: string } | null) {
  const capture = new CaptureApplication({} as never, "session-1");
  Object.assign(capture as object, {
    access: { session: async () => ({ digest: "digest", context: { tenantId: DEMO_TENANT_ID } }) },
    captureRepo: { findExactRetry: vi.fn(async () => replay), persist: vi.fn(async () => ({ job_id: "job-new" })) },
  });
  vi.spyOn(capture, "view").mockImplementation(async jobId => ({ jobId }) as never);
  return capture;
}
const body = (practiceJob?: true) => ({ contractVersion: "job_capture_v1", requested_tenant_id: DEMO_TENANT_ID, captureId: randomUUID(),
  source: { kind: "text", text: "Paint the porch £120." }, fixtureId: "fm-m1", ...(practiceJob ? { practiceJob } : {}) });

describe("FM-M1 job_started skips the guided practice job", () => {
  beforeEach(() => { vi.stubEnv("JOBGUARD_LOCAL_V2", "1"); recordPilotEvent.mockClear(); practiceList.mockReset(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("counts a new ordinary job as started", async () => {
    await expect(app(null).capture(body())).resolves.toEqual({ jobId: "job-new" });
    expect(recordPilotEvent).toHaveBeenCalledWith(expect.anything(), expect.anything(), "session-1", "job_started", "job-new");
  });
  it("counts an exact retry of an ordinary job (a repeat adds nothing in the database)", async () => {
    await app({ job_id: "job-old" }).capture(body());
    expect(recordPilotEvent).toHaveBeenCalledWith(expect.anything(), expect.anything(), "session-1", "job_started", "job-old");
  });
  it("does not count a new guided practice job", async () => {
    practiceList.mockResolvedValue(["job-new"]);
    await expect(app(null).capture(body(true))).resolves.toEqual({ jobId: "job-new" });
    expect(recordPilotEvent).not.toHaveBeenCalled();
  });
  it("does not count an exact retry of the guided practice job", async () => {
    practiceList.mockResolvedValue(["job-old"]);
    await expect(app({ job_id: "job-old" }).capture(body(true))).resolves.toEqual({ jobId: "job-old" });
    expect(recordPilotEvent).not.toHaveBeenCalled();
  });
});
